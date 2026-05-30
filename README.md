# CoinDCX Futures Dashboard

A personal dashboard that pulls live data from your CoinDCX account: goal ladder
(₹10k → ₹2L), top-5 24h gainers, a candlestick chart, a Stochastic 7/3/10
indicator, and this-month futures P/L. Dark mode, full-width, auto-refresh.

Your API **secret never reaches the browser** — it lives only as an environment
variable on the server and is used to sign requests with HMAC-SHA256.

## 1. Get a CoinDCX API key
CoinDCX → Settings → API Management → Create New API Key.
**Give it READ-ONLY permissions** (balances + history). Do NOT enable
trading or withdrawals. Copy the key and secret (secret is shown once).

## 2. Deploy on Railway
1. Push this folder to a GitHub repo (or use Railway's "Deploy from local").
2. On https://railway.app → New Project → Deploy from GitHub repo → pick it.
3. Railway auto-detects Node and runs `npm start`.
4. Go to the service → **Variables** tab → add two variables:
   - `COINDCX_API_KEY` = your key
   - `COINDCX_API_SECRET` = your secret
5. Open the generated URL. Public data (chart, gainers, stochastic) works
   immediately; account data (balance, P/L) appears once the keys are set.

## 3. Run locally (optional)
```
npm install
COINDCX_API_KEY=xxx COINDCX_API_SECRET=yyy npm start
# open http://localhost:3000
```

## Notes / troubleshooting
- **Balance** now reads your **futures wallet** (`/derivatives/futures/wallets`)
  and falls back to spot. Shows INR, plus any USDT margin. Flip the **Manual
  portfolio** toggle to type a number instead.
- **Monthly P/L** tries several known trade-history request shapes and uses
  whichever your account accepts.
- **If balance or P/L still looks wrong**, open `/api/debug` on your deployed URL
  (e.g. `https://your-app.up.railway.app/api/debug`). It prints the status,
  field names, and a one-row sample of each private endpoint — no secrets. Share
  that output and the exact endpoint/fields can be locked in.
- **Gainers** come from the public ticker (`change_24_hour`), all markets.
- **Stochastic 7/3/10** = %K length 7, %K smoothing 3, %D smoothing 10.
- Projections assume every trade wins. One loss resets the path.
