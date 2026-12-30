// Pumpathon server — zero dependencies, Node 18+.
// Timer rule: total live time = BASE_SECONDS + peakHolders * SECONDS_PER_HOLDER.
const http = require('http');
const fs = require('fs');
const path = require('path');

// tiny .env loader (Replit Secrets work too)
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && !line.trim().startsWith('#') && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
} catch {}

const PORT = Number(process.env.PORT) || 3000;
const HELIUS_API_KEY = process.env.HELIUS_API_KEY || '';
const TOKEN_MINT = process.env.TOKEN_MINT || 'Ei12VM85B4sutEhjPE6Nb428Ajro9HsEZyCnv2aPpump';
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const SECONDS_PER_HOLDER = Number(process.env.SECONDS_PER_HOLDER) || 10;
const BASE_SECONDS = Number(process.env.BASE_SECONDS) || 0;
const MIN_HOLDER_USD = process.env.MIN_HOLDER_USD !== undefined ? Number(process.env.MIN_HOLDER_USD) : 1; // only wallets holding at least this much count
const HOLDER_POLL_MS = (Number(process.env.HOLDER_POLL_SECONDS) || 20) * 1000;
const STREAM_URL = process.env.STREAM_URL || (TOKEN_MINT ? `https://pump.fun/coin/${TOKEN_MINT}` : 'https://pump.fun');
const DEMO = !HELIUS_API_KEY; // without a Helius key the holder count is simulated

const AUTO_START = process.env.AUTO_START !== 'false'; // start the clock by itself as soon as the coin has holders

const DATA_DIR = path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');

let state = { startedAt: null, endedAt: null, holders: 0, peakHolders: 0, events: [], market: null, lastSync: null };

if (!DEMO) {
  try {
    const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    // a different CA in secrets means a different coin: start clean
    if (saved.mint === TOKEN_MINT) Object.assign(state, saved);
  } catch {}
  state.mint = TOKEN_MINT;
  const t = Date.parse(process.env.START_TIME || '');
  if (!state.startedAt && t) state.startedAt = t;
}

let saveTimer = null;
function save() {
  if (DEMO || saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    fs.mkdir(DATA_DIR, { recursive: true }, () =>
      fs.writeFile(STATE_FILE, JSON.stringify(state), () => {}));
  }, 500);
}

const totalMs = () => (BASE_SECONDS + state.peakHolders * SECONDS_PER_HOLDER) * 1000;
const endsAt = () => (state.startedAt ? state.startedAt + totalMs() : null);

function setHolders(n) {
  state.holders = n;
  state.lastSync = Date.now();
  if (!state.endedAt && n > state.peakHolders) {
    const added = n - state.peakHolders;
    // the very first sync is the starting balance, not a "new holder" event
    if (state.peakHolders > 0) {
      state.events.unshift({ t: Date.now(), added, seconds: added * SECONDS_PER_HOLDER, holders: n });
      state.events.length = Math.min(state.events.length, 40);
    }
    state.peakHolders = n;
  }
  if (AUTO_START && !DEMO && !state.startedAt && !state.hold && n > 0) {
    state.startedAt = Date.now(); state.endedAt = null; state.events = [];
    console.log(`[clock] coin is live with ${n} holders, clock started`);
  }
  save();
}

// ---- data sources -------------------------------------------------------
async function rpc(method, params) {
  const r = await fetch(`https://mainnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error(`Helius HTTP ${r.status}`);
  const j = await r.json();
  if (j.error) throw new Error(j.error.message || 'Helius RPC error');
  return j.result;
}

let decimals = null;
let tokenProgram = null;
let priceAt = 0;
async function getPriceUsd() {
  if (Date.now() - priceAt > 15000) await syncMarket();
  if (state.market && state.market.priceUsd && Date.now() - priceAt < 120000) return state.market.priceUsd;
  // fallback: Helius' own price for the asset
  const a = await rpc('getAsset', { id: TOKEN_MINT }).catch(() => null);
  const p = a && a.token_info && a.token_info.price_info && a.token_info.price_info.price_per_token;
  return Number(p) || null;
}

// Unique wallets whose balance is worth at least MIN_HOLDER_USD.
async function fetchHolderCount() {
  // Read token accounts straight from the token program that owns the mint.
  // Works for both classic SPL tokens and Token-2022 (what pump.fun mints now).
  if (!tokenProgram) {
    const info = await rpc('getAccountInfo', [TOKEN_MINT, { encoding: 'base64', dataSlice: { offset: 0, length: 0 } }]);
    if (!info || !info.value) throw new Error('Coin has not launched yet (CA not on chain)');
    tokenProgram = info.value.owner;
  }
  let minRaw = 0;
  if (MIN_HOLDER_USD > 0) {
    if (decimals === null) decimals = (await rpc('getTokenSupply', [TOKEN_MINT])).value.decimals;
    const price = await getPriceUsd();
    if (!price) throw new Error(`No price for the coin yet, so $${MIN_HOLDER_USD}+ holders can't be counted`);
    minRaw = (MIN_HOLDER_USD / price) * 10 ** decimals;
  }
  const accounts = await rpc('getProgramAccounts', [tokenProgram, {
    encoding: 'base64',
    dataSlice: { offset: 32, length: 40 }, // owner (32 bytes) + amount (u64)
    filters: [{ memcmp: { offset: 0, bytes: TOKEN_MINT } }],
  }]);
  const owners = new Map();
  for (const a of accounts) {
    const buf = Buffer.from(a.account.data[0], 'base64');
    if (buf.length < 40) continue;
    const owner = buf.subarray(0, 32).toString('hex');
    owners.set(owner, (owners.get(owner) || 0) + Number(buf.readBigUInt64LE(32)));
  }
  let n = 0;
  for (const amt of owners.values()) if (amt > 0 && amt >= minRaw) n++;
  return n;
}

let syncing = false;
let lastError = null;
async function syncHolders() {
  if (syncing) return;
  syncing = true;
  try {
    setHolders(await fetchHolderCount());
    lastError = null;
  } catch (e) {
    lastError = e.message;
    console.error('[holders]', e.message);
  } finally {
    syncing = false;
  }
}

async function syncMarket() {
  try {
    const r = await fetch(`https://api.dexscreener.com/tokens/v1/solana/${TOKEN_MINT}`, { signal: AbortSignal.timeout(10000) });
    const pairs = await r.json();
    if (!Array.isArray(pairs) || !pairs.length) return;
    const p = pairs.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0))[0];
    state.market = {
      name: p.baseToken?.name, symbol: p.baseToken?.symbol,
      priceUsd: Number(p.priceUsd) || null, marketCap: p.marketCap || p.fdv || null,
    };
    if (state.market.priceUsd) priceAt = Date.now();
  } catch {}
}

if (DEMO) {
  // Simulated data so the site is fully explorable before keys are plugged in.
  state.peakHolders = state.holders = 2140;
  state.startedAt = Date.now() - (3 * 3600 + 47 * 60) * 1000;
  syncMarket(); setInterval(syncMarket, 60000);
  setInterval(() => {
    if (Math.random() < 0.55) setHolders(state.peakHolders + 1 + Math.floor(Math.random() * 3));
  }, 4000);
} else {
  syncHolders();
  setInterval(syncHolders, HOLDER_POLL_MS);
  setInterval(syncMarket, 30000);
}

// ---- http ---------------------------------------------------------------
function publicState() {
  return {
    demo: DEMO, mint: TOKEN_MINT, streamUrl: STREAM_URL, now: Date.now(),
    startedAt: state.startedAt, endsAt: endsAt(), endedAt: state.endedAt,
    holders: state.holders, peakHolders: state.peakHolders,
    secondsPerHolder: SECONDS_PER_HOLDER, baseSeconds: BASE_SECONDS, minHolderUsd: MIN_HOLDER_USD, launched: DEMO || !!tokenProgram, autoStart: AUTO_START && !state.hold,
    events: state.events.slice(0, 12), market: state.market, lastSync: state.lastSync,
  };
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.webp': 'image/webp', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json' };
const PUBLIC = path.join(__dirname, 'public');

function json(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  if (p === '/api/state') return json(res, 200, publicState());

  if (p.startsWith('/api/admin/')) {
    if (req.method !== 'POST') return json(res, 405, { error: 'POST only' });
    if (DEMO) return json(res, 400, { error: 'Demo mode: set HELIUS_API_KEY first' });
    const key = req.headers['x-admin-key'] || url.searchParams.get('key') || '';
    if (!ADMIN_KEY || key !== ADMIN_KEY) return json(res, 401, { error: 'Wrong admin key' });
    const action = p.slice('/api/admin/'.length);
    if (action === 'start') {
      state.startedAt = Date.now(); state.endedAt = null; state.events = []; state.hold = false;
      state.peakHolders = state.holders; // the clock starts from who holds right now
    } else if (action === 'stop') {
      if (state.startedAt && !state.endedAt) state.endedAt = Date.now();
    } else if (action === 'reset') {
      state.startedAt = null; state.endedAt = null; state.events = []; state.peakHolders = state.holders;
      state.hold = true; // stay on "starting soon" until Start is pressed
    } else if (action === 'status') {
      return json(res, 200, { ...publicState(), lastError });
    } else return json(res, 404, { error: 'Unknown action' });
    save();
    return json(res, 200, { ok: true, ...publicState() });
  }

  let file = p === '/' ? '/index.html' : p === '/admin' ? '/admin.html' : p;
  file = path.normalize(path.join(PUBLIC, file));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Not found'); }
    const ext = path.extname(file);
    res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=86400' });
    res.end(buf);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Pumpathon running on :${PORT} ${DEMO ? '(DEMO holder count — set HELIUS_API_KEY)' : `tracking ${TOKEN_MINT}`}`);
});
