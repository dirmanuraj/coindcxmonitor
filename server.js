/* ------------------------------------------------------------------
   CoinDCX Futures Dashboard — backend
   Holds your API key/secret as ENV VARS (never sent to the browser),
   signs private requests with HMAC-SHA256, and proxies public data.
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

/* ---- helper: signed POST to a private CoinDCX endpoint ---- */
async function signedPost(endpoint, extraBody = {}) {
  if (!KEY || !SECRET) throw new Error('API key/secret not set in environment');
  const body = { timestamp: Date.now(), ...extraBody };
  const payload   = JSON.stringify(body);
  const signature = crypto.createHmac('sha256', SECRET).update(payload).digest('hex');
  const res = await fetch(BASE + endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-AUTH-APIKEY': KEY,
      'X-AUTH-SIGNATURE': signature,
    },
    body: payload,
  });
  const text = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`CoinDCX ${res.status}: ${JSON.stringify(text)}`);
  return text;
}

/* =========================  PUBLIC  ========================= */

// Whether private (account) features are usable
app.get('/api/status', (req, res) => {
  res.json({ keyConfigured: Boolean(KEY && SECRET) });
});

// Top gainers in 24h (from the public ticker — change_24_hour)
app.get('/api/gainers', async (req, res) => {
  try {
    const r = await fetch(BASE + '/exchange/ticker');
    const data = await r.json();
    const ranked = data
      .filter(t => t.change_24_hour !== undefined && t.change_24_hour !== null)
      .map(t => ({
        market: t.market,
        last: parseFloat(t.last_price),
        change: parseFloat(t.change_24_hour),
        volume: parseFloat(t.volume || 0),
      }))
      .filter(t => !isNaN(t.change))
      .sort((a, b) => b.change - a.change)
      .slice(0, 5);
    res.json(ranked);
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// Candles for the chart + Stochastic(7,3,10) computed server-side
app.get('/api/candles', async (req, res) => {
  try {
    const pair     = req.query.pair     || 'B-BTC_USDT';
    const interval = req.query.interval || '1h';
    const url = `${PUBLIC_BASE}/market_data/candles?pair=${encodeURIComponent(pair)}&interval=${interval}&limit=300`;
    const r = await fetch(url);
    const raw = await r.json();
    if (!Array.isArray(raw)) throw new Error('Unexpected candle response: ' + JSON.stringify(raw).slice(0, 200));

    // CoinDCX returns newest-first; normalise to oldest-first
    const candles = raw
      .map(c => ({ time: Math.floor(c.time / 1000), open: c.open, high: c.high, low: c.low, close: c.close }))
      .sort((a, b) => a.time - b.time);

    const stoch = stochastic(candles, 7, 3, 10); // %K len 7, %K smooth 3, %D 10
    res.json({ candles, stoch });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

/* ----- Stochastic %K/%D (TradingView style: kLen, kSmooth, dSmooth) ----- */
function sma(arr, len) {
  const out = [];
  for (let i = 0; i < arr.length; i++) {
    if (i < len - 1 || arr[i] == null) { out.push(null); continue; }
    let s = 0, ok = true;
    for (let j = i - len + 1; j <= i; j++) { if (arr[j] == null) { ok = false; break; } s += arr[j]; }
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
  const k = sma(rawK, kSmooth);
  const d = sma(k, dSmooth);
  return c.map((cd, i) => ({ time: cd.time, k: k[i], d: d[i] })).filter(p => p.k != null);
}

/* =========================  PRIVATE  ========================= */

// Account balances
app.get('/api/balances', async (req, res) => {
  try { res.json(await signedPost('/exchange/v1/users/balances')); }
  catch (e) { res.status(502).json({ error: e.message }); }
});

// Open futures positions
app.get('/api/positions', async (req, res) => {
  try {
    const data = await signedPost('/exchange/v1/derivatives/futures/positions',
      { page: '1', size: '50', margin_currency_short_name: ['INR', 'USDT'] });
    res.json(data);
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// This-month futures trade history + realized P/L summary
app.get('/api/trades-month', async (req, res) => {
  try {
    const now   = new Date();
    const start = new Date(now.getFullYear(), now.getMonth(), 1).getTime(); // 1st of this month
    // NOTE: endpoint/field names below match CoinDCX futures trade history.
    // If your account returns 404 or different fields, adjust the path / keys here only.
    const data = await signedPost('/exchange/v1/derivatives/futures/trades',
      { page: '1', size: '200' });

    const list = Array.isArray(data) ? data : (data.data || data.trades || []);
    const month = list.filter(t => {
      const ts = t.created_at || t.timestamp || t.created_at_ms || 0;
      const ms = ts > 1e12 ? ts : ts * 1000;
      return ms >= start;
    });

    let realized = 0, fees = 0, wins = 0, losses = 0, volume = 0;
    month.forEach(t => {
      const pnl = parseFloat(t.pnl ?? t.realized_pnl ?? t.profit ?? 0) || 0;
      realized += pnl;
      fees     += parseFloat(t.fee ?? t.fee_amount ?? 0) || 0;
      volume   += parseFloat(t.total_value ?? t.value ?? 0) || 0;
      if (pnl > 0) wins++; else if (pnl < 0) losses++;
    });

    res.json({
      monthStart: start,
      tradeCount: month.length,
      wins, losses,
      winRate: month.length ? (wins / month.length) * 100 : 0,
      realizedPnl: realized,
      fees,
      netPnl: realized - fees,
      volume,
      trades: month.slice(0, 50),
    });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.listen(PORT, () => console.log(`Dashboard running on :${PORT}`));
