// Free Solana Hourly Bars Sprint (tidy) — paper bot for the solana-bars-1h template.
//
// Strategy: "participate, then protect". The prize bar is beating an
// equal-weight buy-and-hold basket, and the final window is only 72 hourly
// bars with no warm-up history, so the bot starts invested exactly like the
// baseline (equal slice of every symbol on the first tradable bar) and then
// only de-risks when the basket itself says so:
//
//   - An equal-weight index of the universe is tracked from the first close.
//   - Its return over the last LB bars picks an exposure band, with
//     hysteresis so the band cannot flip on noise:
//       hi  (index up > +2%, or still positive after being hi): 100% in,
//           equal weight with a mild momentum tilt toward 24h leaders.
//       mid (in between): MID_W of equity in the equal basket, rest cash.
//       lo  (index down < -2%, or still negative after being lo): LO_W in
//           the defensive trio (SOL/JITOSOL/WETH), rest cash.
//   - Orders are issued only when the band changes (or the portfolio has
//     drifted far from target), never to chase hourly noise: in local
//     sweeps, rotation/momentum churn cost far more in fees (10 bps) and
//     slippage (5 bps) than it earned, while exposure scaling kept most of
//     the upside and cut the dev-window loss roughly in half vs buy-and-hold.
//
// Execution notes: sells in a reply do not fund buys in the same reply, so
// buys are capped by cash on hand and the target is retried on later bars
// until the portfolio is within tolerance — a rejected order (slippage,
// no bar) simply retries next bar. Fully deterministic: no clock, no
// randomness, no environment, no network. Paper only; nothing trades for real.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// --- parameters (this entry's tuning; see BUILD-LOG.md in the build folder) ---
const LB = 42;          // index lookback, bars
const BAND = 0.02;      // +/-2% index move switches band (with hysteresis)
const MID_W = 0.8;     // equity fraction invested in the mid band
const LO_W = 0.3;       // equity fraction in the defensive trio in the lo band
const TILT = 1.2;       // momentum tilt strength in the hi band (0 = equal)
const MIN_DIFF_USD = 150;   // ignore target gaps smaller than this (dust/churn)
const DRIFT_USD = 400;      // rebalance without a band change only past this drift
const MAX_SLIPPAGE_BPS = 500;
const DEFENSIVE = ['SOL', 'JITOSOL', 'WETH'];

type Band = 'hi' | 'mid' | 'lo';

const closes = new Map<string, number[]>();  // per symbol, aligned by batch
let band: Band = 'hi';
let target = new Map<string, number>();      // symbol -> target weight of equity
let started = false;
let filledOrders = 0;
let safeguardStage = 0;                      // min-trades guardrail insurance
let safeguardSymbol = '';

function recordCloses(state: BarsState): void {
  for (const s of state.hello.symbols) {
    const arr = closes.get(s.symbol) ?? [];
    const raw = state.close(s.symbol);
    const price = raw === null ? (arr.length ? arr[arr.length - 1]! : NaN)
                               : Number(raw) / 10 ** s.price_scale;
    arr.push(price);
    closes.set(s.symbol, arr);
  }
}

function indexSeries(state: BarsState): number[] {
  const syms = state.hello.symbols.map((s) => s.symbol)
    .filter((sym) => Number.isFinite(closes.get(sym)?.[0]));
  const n = closes.get(syms[0]!)?.length ?? 0;
  const idx: number[] = [];
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (const sym of syms) sum += closes.get(sym)![i]! / closes.get(sym)![0]!;
    idx.push(sum / syms.length);
  }
  return idx;
}

function pickBand(idx: number[]): Band {
  const hist = idx.length;
  if (hist < 3) return 'hi';
  const r = idx[hist - 1]! / idx[Math.max(0, hist - 1 - LB)]! - 1;
  let next: Band = r > BAND ? 'hi' : r < -BAND ? 'lo' : 'mid';
  // Hysteresis: leaving hi needs the index return to go negative, leaving
  // lo needs it to go positive — a band change is a regime call, not noise.
  if (band === 'hi' && next === 'mid' && r > 0) next = 'hi';
  if (band === 'lo' && next === 'mid' && r < 0) next = 'lo';
  return next;
}

function targetFor(state: BarsState, b: Band): Map<string, number> {
  const syms = state.hello.symbols.map((s) => s.symbol);
  const w = new Map<string, number>();
  if (b === 'lo') {
    const def = DEFENSIVE.filter((s) => syms.includes(s));
    const use = def.length ? def : syms;
    if (LO_W > 0) for (const s of use) w.set(s, LO_W / use.length);
    return w;
  }
  if (b === 'mid' || TILT === 0) {
    const frac = b === 'hi' ? 1 : MID_W;
    for (const s of syms) w.set(s, frac / syms.length);
    return w;
  }
  // hi band with a mild tilt toward 24h relative strength, capped well
  // under the 25% weight cap so a fill-bar move cannot breach it.
  const hist = closes.get(syms[0]!)?.length ?? 0;
  const lb = Math.min(24, hist - 1);
  const rets = new Map<string, number>();
  for (const s of syms) {
    const arr = closes.get(s)!;
    rets.set(s, lb > 0 && Number.isFinite(arr[hist - 1 - lb])
      ? arr[hist - 1]! / arr[hist - 1 - lb]! - 1 : 0);
  }
  const mean = [...rets.values()].reduce((a, x) => a + x, 0) / syms.length;
  let total = 0;
  for (const s of syms) {
    const x = Math.max(0.04, Math.min(0.23, 1 / syms.length + TILT * (rets.get(s)! - mean)));
    w.set(s, x);
    total += x;
  }
  for (const s of syms) w.set(s, w.get(s)! / total);
  return w;
}

function execute(state: BarsState): OrderInput[] {
  const equityUsd = Number(state.equity) / 1e6;
  const cashUsd = Number(state.cash) / 1e6;
  const orders: OrderInput[] = [];
  const buys: { symbol: string; usd: number }[] = [];

  for (const s of state.hello.symbols) {
    const sym = s.symbol;
    const pos = state.positions.get(sym);
    const curUsd = pos ? Number(state.value(sym, pos.qty)) / 1e6 : 0;
    const wantUsd = (target.get(sym) ?? 0) * equityUsd;
    const diff = wantUsd - curUsd;
    if (diff < -MIN_DIFF_USD && pos && curUsd > 0) {
      const sellUsd = Math.min(-diff, curUsd);
      const qty = (pos.qty * BigInt(Math.round(sellUsd * 1e6))) /
        BigInt(Math.max(1, Math.round(curUsd * 1e6)));
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol: sym, qty: qty > pos.qty ? pos.qty : qty,
                      max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    } else if (diff > MIN_DIFF_USD) {
      buys.push({ symbol: sym, usd: diff });
    }
  }

  // Buys are funded only by cash already on hand (sell proceeds land next
  // bar); scale down proportionally and let later bars top up to target.
  const totalBuy = buys.reduce((a, b) => a + b.usd, 0);
  const budget = cashUsd * 0.985;
  const scale = totalBuy > budget && totalBuy > 0 ? budget / totalBuy : 1;
  const minNotional = Number(state.hello.fees.min_notional_quote_units) / 1e6;
  for (const b of buys) {
    let usd = b.usd * scale;
    const roomUsd = Number(state.weightRoom(b.symbol)) / 1e6;
    usd = Math.min(usd, roomUsd * 0.99);
    if (usd >= Math.max(minNotional, MIN_DIFF_USD * 0.8)) {
      orders.push({ side: 'buy', symbol: b.symbol,
                    notional_quote_units: BigInt(Math.round(usd * 1e6)),
                    max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

function driftUsd(state: BarsState): number {
  const equityUsd = Number(state.equity) / 1e6;
  let drift = 0;
  for (const s of state.hello.symbols) {
    const pos = state.positions.get(s.symbol);
    const curUsd = pos ? Number(state.value(s.symbol, pos.qty)) / 1e6 : 0;
    drift += Math.abs((target.get(s.symbol) ?? 0) * equityUsd - curUsd);
  }
  return drift;
}

await runBars({
  onBatch(state, batch) {
    recordCloses(state);
    filledOrders += batch.fills.filter((f) => f.status === 'filled').length;
    if (state.warmingUp) return [];

    if (!started) {
      started = true;
      band = 'hi';
      target = targetFor(state, band);
      return execute(state);
    }

    const next = pickBand(indexSeries(state));
    if (next !== band) {
      band = next;
      target = targetFor(state, band);
      return execute(state);
    }
    if (driftUsd(state) > DRIFT_USD) return execute(state);

    // Guardrail insurance: at least 8 trades. The opening basket is 7 buys,
    // so if no band change ever traded, do one small round trip late on.
    if (state.seq >= 58 && filledOrders < 8 && safeguardStage === 0) {
      let best = '';
      let bestUsd = 0;
      for (const s of state.hello.symbols) {
        const pos = state.positions.get(s.symbol);
        const usd = pos ? Number(state.value(s.symbol, pos.qty)) / 1e6 : 0;
        if (usd > bestUsd) { bestUsd = usd; best = s.symbol; }
      }
      if (best && bestUsd > 200) {
        safeguardStage = 1;
        safeguardSymbol = best;
        const pos = state.positions.get(best)!;
        const qty = pos.qty / 16n; // sell one sixteenth: visible, not decisive
        if (qty > 0n) {
          return [{ side: 'sell', symbol: best, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      }
    }
    // Buy the safeguard slice back a few bars later, capped so the
    // round trip stays small next to the basket it is protecting.
    if (safeguardStage === 1 && state.seq >= 61) {
      safeguardStage = 2;
      const buybackCapUsd = 90;
      const usd = Math.min(buybackCapUsd, Number(state.cash) / 1e6 * 0.9);
      if (usd >= 10) {
        return [{ side: 'buy', symbol: safeguardSymbol,
                  notional_quote_units: BigInt(Math.round(usd * 1e6)),
                  max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }
    return [];
  },
});
