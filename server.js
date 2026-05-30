/* ------------------------------------------------------------------
   CoinDCX Futures Dashboard — backend
   API key/secret live ONLY as env vars and never reach the browser.
   Private requests are signed with HMAC-SHA256.
------------------------------------------------------------------- */
const express = require('express');
const crypto  = require('crypto');
const path    = require('path');

const app  = express();
const PORT = process.env.PORT || 3000;

const BASE        = 'https://api.coindcx.com';
const PUBLIC_BASE = 'https://public.coindcx.com';
const KEY    = process.env.COINDCX_API_KEY    || '';
const SECRET = process.env.COINDCX_API_SECRET || '';

app.use(express.static(path.join(__dirname, 'public')));

/* signed POST to a private CoinDCX endpoint */
async function signedPost(endpoint, extraBody = {}) {
  if (!KEY || !SECRET) throw new Error('API key/secret not set in environment');
  const body      = { timestamp: Date.now(), ...extraBody };
  const payload   = JSON.stringify(body);
  const signature = crypto.createHmac('sha256', SECRET).update(payload).digest('hex');
  const res = await fetch(BASE + endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-AUTH-APIKEY': KEY, 'X-AUTH-SIGNATURE': signature },
    body: payload,
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

/* try a list of {endpoint, body} and return the first that succeeds */
async function tryAll(candidates) {
  const attempts = [];
  for (const c of candidates) {
    try {
      const r = await signedPost(c.endpoint, c.body || {});
      attempts.push({ endpoint: c.endpoint, body: c.body || {}, status: r.status, ok: r.ok });
      if (r.ok) return { hit: c, data: r.data, attempts };
    } catch (e) {
      attempts.push({ endpoint: c.endpoint, error: e.message });
    }
  }
  return { hit: null, data: null, attempts };
}

const arr = d => Array.isArray(d) ? d : (d?.data || d?.trades || d?.result || d?.positions || []);

/* =========================  PUBLIC  ========================= */

app.get('/api/status', (req, res) => res.json({ keyConfigured: Boolean(KEY && SECRET) }));

app.get('/api/gainers', async (req, res) => {
  try {
    const r = await fetch(BASE + '/exchange/ticker');
    const data = await r.json();
    const ranked = data
      .map(t => ({ market: t.market, last: parseFloat(t.last_price), change: parseFloat(t.change_24_hour), volume: parseFloat(t.volume || 0) }))
      .filter(t => !isNaN(t.change))
      .sort((a, b) => b.change - a.change)
      .slice(0, 5);
    res.json(ranked);
  } catch (e) { res.status(502).json({ error: e.message }); }
});

app.get('/api/candles', async (req, res) => {
  try {
    const pair     = req.query.pair     || 'B-BTC_USDT';
    const interval = req.query.interval || '1h';
    const r = await fetch(`${PUBLIC_BASE}/market_data/candles?pair=${encodeURIComponent(pair)}&interval=${interval}&limit=300`);
    const raw = await r.json();
    if (!Array.isArray(raw)) throw new Error('Unexpected candle response: ' + JSON.stringify(raw).slice(0, 200));
    const candles = raw.map(c => ({ time: Math.floor(c.time / 1000), open: c.open, high: c.high, low: c.low, close: c.close }))
                       .sort((a, b) => a.time - b.time);
    res.json({ candles, stoch: stochastic(candles, 7, 3, 10) });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

function sma(a, len) {
  const out = [];
  for (let i = 0; i < a.length; i++) {
    if (i < len - 1 || a[i] == null) { out.push(null); continue; }
    let s = 0, ok = true;
    for (let j = i - len + 1; j <= i; j++) { if (a[j] == null) { ok = false; break; } s += a[j]; }
    out.push(ok ? s / len : null);
  }
  return out;
}
function stochastic(c, kLen, kSmooth, dSmooth) {
  const rawK = c.map((_, i) => {
    if (i < kLen - 1) return null;
    let hi = -Infinity, lo = Infinity;
    for (let j = i - kLen + 1; j <= i; j++) { hi = Math.max(hi, c[j].high); lo = Math.min(lo, c[j].low); }
    return hi === lo ? 50 : (100 * (c[i].close - lo) / (hi - lo));
  });
  const k = sma(rawK, kSmooth), d = sma(k, dSmooth);
  return c.map((cd, i) => ({ time: cd.time, k: k[i], d: d[i] })).filter(p => p.k != null);
}

/* =========================  PRIVATE  ========================= */

/* Balance: sum INR (+USDT) across ALL wallets — spot AND futures.
   Aggregates every wallet that responds, and reports the futures call
   status so the UI can flag a permission problem instead of hiding it. */
app.get('/api/balances', async (req, res) => {
  try {
    let inr = 0, usdt = 0;
    const sources = [];
    const seen = new Set();
    let futuresStatus = null, futuresMsg = '';

    const absorb = (label, list) => {
      let added = false;
      list.forEach(w => {
        const cur = (w.currency_short_name || w.asset || w.currency || w.margin_currency_short_name || '').toUpperCase();
        const bal = (parseFloat(w.balance ?? w.available_balance ?? w.available ?? 0) || 0)
                  + (parseFloat(w.locked_balance ?? w.locked ?? w.in_order ?? 0) || 0);
        if (!cur || bal <= 0) return;
        const key = label + ':' + cur + ':' + bal;
        if (seen.has(key)) return;
        seen.add(key);
        if (cur === 'INR')  { inr  += bal; added = true; }
        if (cur === 'USDT') { usdt += bal; added = true; }
      });
      if (added) sources.push(label);
    };

    const spot = await signedPost('/exchange/v1/users/balances');
    if (spot.ok && Array.isArray(spot.data)) absorb('spot', spot.data);

    const fcands = [
      { endpoint: '/exchange/v1/derivatives/futures/wallets' },
      { endpoint: '/exchange/v1/derivatives/futures/wallets', body: { margin_currency_short_name: 'INR' } },
      { endpoint: '/exchange/v1/derivatives/futures/wallets', body: { margin_currency_short_name: 'USDT' } },
    ];
    for (const c of fcands) {
      const r = await signedPost(c.endpoint, c.body || {});
      if (futuresStatus === null) { futuresStatus = r.status; futuresMsg = (r.data && (r.data.message || r.data.error)) || ''; }
      if (r.ok) { futuresStatus = r.status; absorb('futures', arr(r.data)); }
    }

    let hint = '';
    if (inr === 0 && usdt === 0 && futuresStatus && futuresStatus !== 200) {
      hint = (futuresStatus === 401 || futuresStatus === 403)
        ? 'futures rejected (' + futuresStatus + ') — enable the Futures permission on your CoinDCX API key'
        : 'futures call returned ' + futuresStatus + (futuresMsg ? ' · ' + futuresMsg : '');
    }

    res.json({ inr, usdt, source: sources.join(' + ') || 'none', futuresStatus, hint });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

/* This-month futures P/L. Tries the known trade-history shapes, then
   falls back to wallet transactions, then closed positions. */
app.get('/api/trades-month', async (req, res) => {
  try {
    const now   = new Date();
    const start = new Date(now.getFullYear(), now.getMonth(), 1).getTime();

    const result = await tryAll([
      { endpoint: '/exchange/v1/derivatives/futures/trades', body: { limit: 200 } },
      { endpoint: '/exchange/v1/derivatives/futures/trades', body: {} },
      { endpoint: '/exchange/v1/derivatives/futures/trades', body: { page: '1', size: '200' } },
      { endpoint: '/exchange/v1/derivatives/futures/positions', body: { page: '1', size: '100' } },
      { endpoint: '/exchange/v1/derivatives/futures/wallets/transactions', body: { page: '1', size: '200' } },
    ]);

    if (!result.hit) {
      return res.json({ error: 'no trade endpoint matched', attempts: result.attempts, tradeCount: 0,
        wins: 0, losses: 0, winRate: 0, realizedPnl: 0, fees: 0, netPnl: 0 });
    }

    const list = arr(result.data);
    const tsOf = t => {
      let v = t.created_at ?? t.timestamp ?? t.updated_at ?? t.created_at_ms ?? t.time ?? t.trade_time ?? t.executed_at ?? 0;
      if (typeof v === 'string') { const n = Date.parse(v); v = isNaN(n) ? (parseFloat(v) || 0) : n; }
      return v > 1e12 ? v : v * 1000;
    };
    const pnlOf = t => parseFloat(t.pnl ?? t.realized_pnl ?? t.realised_pnl ?? t.profit ?? t.pl ?? t.amount ?? 0) || 0;
    const feeOf = t => parseFloat(t.fee ?? t.fee_amount ?? t.commission ?? 0) || 0;

    const month = list.filter(t => tsOf(t) >= start);
    let realized = 0, fees = 0, wins = 0, losses = 0;
    month.forEach(t => { const p = pnlOf(t); realized += p; fees += feeOf(t); if (p > 0) wins++; else if (p < 0) losses++; });

    res.json({
      sourceEndpoint: result.hit.endpoint,
      monthStart: start,
      tradeCount: month.length,
      wins, losses,
      winRate: month.length ? (wins / month.length) * 100 : 0,
      realizedPnl: realized,
      fees,
      netPnl: realized - fees,
      sampleKeys: month[0] ? Object.keys(month[0]) : (list[0] ? Object.keys(list[0]) : []),
    });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

/* Diagnostic: shows what each private endpoint returns (no secrets).
   Visit /api/debug once if balance or P/L looks wrong, and share the output. */
app.get('/api/debug', async (req, res) => {
  const eps = [
    { endpoint: '/exchange/v1/derivatives/futures/wallets' },
    { endpoint: '/exchange/v1/derivatives/futures/wallets', body: { margin_currency_short_name: 'INR' } },
    { endpoint: '/exchange/v1/derivatives/futures/wallets/details' },
    { endpoint: '/exchange/v1/derivatives/futures/balances' },
    { endpoint: '/exchange/v1/users/balances' },
    { endpoint: '/exchange/v1/derivatives/futures/trades', body: { limit: 5 } },
    { endpoint: '/exchange/v1/derivatives/futures/trades', body: {} },
    { endpoint: '/exchange/v1/derivatives/futures/positions', body: { page: '1', size: '5' } },
    { endpoint: '/exchange/v1/derivatives/futures/wallets/transactions', body: { page: '1', size: '5' } },
  ];
  const out = [];
  for (const e of eps) {
    try {
      const r = await signedPost(e.endpoint, e.body || {});
      const sample = Array.isArray(r.data) ? r.data.slice(0, 1) : r.data;
      out.push({ endpoint: e.endpoint, body: e.body || {}, status: r.status, ok: r.ok,
        count: Array.isArray(r.data) ? r.data.length : undefined,
        keys: (Array.isArray(r.data) && r.data[0]) ? Object.keys(r.data[0]) : (r.data && typeof r.data === 'object' ? Object.keys(r.data) : []),
        sample });
    } catch (err) { out.push({ endpoint: e.endpoint, error: err.message }); }
  }
  res.json(out);
});

app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.listen(PORT, () => console.log(`Dashboard running on :${PORT}`));
