// Hourly SOL/USDC paper bot: cross-sectional momentum with a trend gate.
// Every 18 bars it ranks the 7 symbols by multi-horizon momentum per unit of
// realised volatility, holds the strongest names at up to the 25% weight cap,
// and sits mostly in cash when no symbol has positive momentum. A hard stop
// exits any position down more than 8% from cost between rebalances.
// Deterministic: decisions depend only on bar closes and account state.

import { runBars } from './vendor/makefun-bars.ts';

// Slow rebalance and a strict entry bar: hourly crypto momentum is mostly
// noise, and every round trip pays 15 bps before it earns anything.
const REBAL_EVERY = 18;
const MAX_NAMES = 4;
const STOP_LOSS = 0.08;
const MIN_TRADE_FRAC = 0.05;
const MOM_MIN = 0.01;

const history = new Map();

function priceOf(state, bar) {
  const meta = state.symbols.get(bar.symbol);
  return Number(bar.c) / 10 ** meta.price_scale;
}

function logRet(series, bars) {
  const n = series.length;
  if (n <= bars) return null;
  return Math.log(series[n - 1] / series[n - 1 - bars]);
}

function realisedVol(series, bars) {
  const n = series.length;
  const m = Math.min(bars, n - 1);
  if (m < 4) return null;
  let mean = 0;
  const rets = [];
  for (let i = n - m; i < n; i++) {
    const r = Math.log(series[i] / series[i - 1]);
    rets.push(r);
    mean += r;
  }
  mean /= m;
  let ss = 0;
  for (const r of rets) ss += (r - mean) * (r - mean);
  return Math.sqrt(ss / m);
}

function scoreSymbol(series) {
  const r6 = logRet(series, 6);
  const r12 = logRet(series, 12);
  const r24 = logRet(series, 24);
  if (r6 === null || r12 === null) return null;
  const vol = realisedVol(series, 24) || 0.01;
  const mom = 0.5 * r6 + 0.3 * r12 + 0.2 * (r24 === null ? r12 : r24);
  return { mom, vol, score: mom / (vol * Math.sqrt(12)) };
}

function targetWeights(state) {
  const scored = [];
  for (const symbol of state.symbols.keys()) {
    const series = history.get(symbol);
    if (!series || series.length < 13) continue;
    const s = scoreSymbol(series);
    if (s) scored.push({ symbol, ...s });
  }
  scored.sort((a, b) => b.score - a.score);
  const cap = state.hello.caps.max_weight_bps / 10000;
  const targets = new Map();
  const positive = scored.filter((s) => s.mom > MOM_MIN).slice(0, MAX_NAMES);
  if (positive.length === 0) {
    // No uptrend anywhere: keep a small probe in the two least-weak names so
    // the book still participates if the tape turns, mostly cash otherwise.
    for (const s of scored.slice(0, 2)) targets.set(s.symbol, cap / 4);
    return targets;
  }
  // Inverse-volatility weights across the winners, capped per name. Breadth
  // gate: a lone positive name in a falling tape gets half exposure, since
  // single-name strength against broad weakness usually mean-reverts.
  const breadthScale = positive.length === 1 ? 0.5 : 1;
  let invSum = 0;
  for (const s of positive) invSum += 1 / s.vol;
  for (const s of positive) {
    const w = Math.min(cap, (1 / s.vol / invSum) * Math.min(1, positive.length * cap)) * breadthScale;
    targets.set(s.symbol, w);
  }
  return targets;
}

function rebalanceOrders(state) {
  const equity = Number(state.equity);
  if (equity <= 0) return [];
  const targets = targetWeights(state);
  const orders = [];
  let cash = Number(state.cash);
  // Sells first so buys can spend the proceeds next bar at the latest.
  for (const [symbol, pos] of state.positions) {
    const value = Number(state.value(symbol, pos.qty));
    const target = (targets.get(symbol) || 0) * equity;
    if (value - target > MIN_TRADE_FRAC * equity && value > 0) {
      const frac = Math.min(1, (value - target) / value);
      const qty = frac >= 0.999 ? pos.qty : (pos.qty * BigInt(Math.floor(frac * 1e6))) / 1000000n;
      if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: 100 });
    }
  }
  for (const [symbol, weight] of targets) {
    const pos = state.positions.get(symbol);
    const value = pos ? Number(state.value(symbol, pos.qty)) : 0;
    const target = weight * equity;
    const deficit = target - value;
    if (deficit > MIN_TRADE_FRAC * equity) {
      const spend = Math.min(deficit, cash * 0.98, Number(state.weightRoom(symbol)));
      if (spend >= 1000000) {
        orders.push({ side: 'buy', symbol, notional_quote_units: BigInt(Math.floor(spend)), max_slippage_bps: 100 });
        cash -= spend;
      }
    }
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

function stopOrders(state) {
  const orders = [];
  for (const [symbol, pos] of state.positions) {
    const value = Number(state.value(symbol, pos.qty));
    const cost = Number(pos.cost);
    if (cost > 0 && value < cost * (1 - STOP_LOSS)) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: 150 });
    }
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      if (!history.has(bar.symbol)) history.set(bar.symbol, []);
      history.get(bar.symbol).push(priceOf(state, bar));
    }
    if (state.warmingUp) return [];
    const stops = stopOrders(state);
    if (stops.length > 0) return stops;
    if (state.seq % REBAL_EVERY !== 0) return [];
    return rebalanceOrders(state);
  },
});
