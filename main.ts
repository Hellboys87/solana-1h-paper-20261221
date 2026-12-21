// Solana 1H Bar Paper Sprint entry: breadth-scaled cross-sectional momentum with cash defense.
//
// The bot speaks the bars-replay protocol through vendor/makefun-bars.ts: hello names the
// universe and caps, each batch carries one hourly bar per symbol plus the fills of the
// orders decided on the previous bar, and the reply is the orders decided on this bar
// (they fill at the next bar's open, so a sell's proceeds can only fund buys decided on
// the batch after the sell fills).
//
// Strategy, in one line: rank the universe by volatility-adjusted blended 12h/36h momentum,
// hold only names with positive momentum above their EMA12, scale how many names and how
// much weight by market breadth (how many names pass both filters), sit in cash when
// breadth collapses, and cut any position that falls 6% from entry or 9% from its peak.
//
// Details:
//   - Score: mean of the 12-bar and 36-bar close-to-close returns (early in a window with
//     no warm-up, each lookback shrinks to the history available, minimum 3 bars), divided
//     by trailing hourly volatility relative to 0.8%/bar, so a quiet major's steady climb
//     can outrank a memecoin's noisy spike.
//   - Breadth regime: >=5 names passing -> hold up to 4 at 25% of equity each (full
//     investment); 3-4 passing -> up to 4 at 21%; 1-2 passing -> up to 2 at 15%; none
//     passing -> cash. This is the cash defense: in a broad selloff the filters empty out
//     and the bot stops feeding the drawdown, which is how it aims to beat buy-and-hold.
//   - Rebalance every 12 bars. Incumbents get hysteresis: a held name ranked within 2
//     places of the cutoff with score above -1% is kept over a marginal challenger, which
//     cuts churn (each rotation pays fee + slippage + pool impact on both legs).
//   - Opening probe: with no warm-up history to rank on, the first tradable batch buys
//     SOL and WETH at 12.5% each so a rally that starts immediately is not missed while
//     the first 6 bars of history accumulate; the first momentum rebalance is at bar 6.
//     With a warm-up (hello.warmup_bars), the warm-up bars are the history, so there is
//     no probe and the first rebalance happens on the first tradable batch.
//   - Stops are checked every bar, not just at rebalances: close 6% under the fill price
//     or 9% under the highest close since entry exits the whole position.
//   - Minimum activity: the guardrails need at least 8 trades. If 18 bars pass with no
//     fill (or, from bar 44, fewer than 8 trades are banked), the weakest holding is
//     rotated into the best-ranked outsider, or the top two names are bought if flat.
//   - Sizing respects caps.max_weight_bps via state.weightRoom and never spends more
//     than 99.5% of cash on one reply's buys. Slippage is left wide open like the house
//     baselines: pool impact on these sizes is small and a rejected order costs a bar.
//
// Deterministic: no clock, no environment, no randomness; ties keep universe order.

import { runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACKS = [12, 36];
const EMA_SPAN = 12;
const REBALANCE_EVERY = 12;
const FIRST_REBALANCE = 6; // bars of history before the first ranking when there is no warm-up
const HYSTERESIS_RANKS = 2;
const HYSTERESIS_FLOOR = -0.01;
const STOP_FROM_ENTRY = 0.06;
const TRAIL_FROM_PEAK = 0.09;
const FORCE_GAP_BARS = 18;
const PROBE_SYMBOLS = ['SOL', 'WETH'];
const PROBE_WEIGHT = 0.125;
const MAX_SLIPPAGE_BPS = 10_000;

/** Close history per symbol (latest known close repeated over a missing bar), by batch. */
const closes = new Map<string, number[]>();
/** Fill price and highest close since entry, per held symbol, for the stop rules. */
const entryPrice = new Map<string, number>();
const peakClose = new Map<string, number>();
/** Target chosen on a rebalance bar whose sells have not filled yet: buy these next batch. */
let entering: { want: string[]; weight: number } | null = null;
let trades = 0;
let lastTradeBar = -99;
let probed = false;

/** Volatility-adjusted blended momentum score, or null without at least 3 bars of history. */
function score(symbol: string): number | null {
  const h = closes.get(symbol);
  if (h === undefined || h.length < 4) return null;
  // A missing first bar is recorded as a 0 placeholder; dividing by it would yield
  // Infinity/NaN, and NaN scores sort unpredictably, so a garbage name could rank
  // first and get bought. Treat non-positive prices as "no score" instead.
  const latest = h[h.length - 1]!;
  if (!(latest > 0)) return null;
  let total = 0;
  let used = 0;
  for (const lookback of LOOKBACKS) {
    const eff = Math.min(lookback, h.length - 1);
    const base = h[h.length - 1 - eff]!;
    if (eff >= 3 && base > 0) {
      total += latest / base - 1;
      used++;
    }
  }
  if (used === 0) return null;
  let blended = total / used;
  if (h.length >= 10) {
    const from = Math.max(1, h.length - 24);
    const rets: number[] = [];
    for (let i = from; i < h.length; i++) {
      if (h[i - 1]! > 0 && h[i]! > 0) rets.push(h[i]! / h[i - 1]! - 1);
    }
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const vol = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length) || 0.01;
    blended = blended / (vol / 0.008);
  }
  return Number.isFinite(blended) ? blended : null;
}

/** True when the latest close sits above the symbol's EMA12 trend line. */
function trendUp(symbol: string): boolean {
  const h = closes.get(symbol);
  if (h === undefined || h.length < 4) return true;
  const k = 2 / (EMA_SPAN + 1);
  let ema = h[0]!;
  for (let i = 1; i < h.length; i++) ema = h[i]! * k + ema * (1 - k);
  return h[h.length - 1]! > ema;
}

/** Buy orders for the wanted symbols not already held, each sized to `weight` of equity. */
function buys(state: BarsState, want: readonly string[], weight: number): BuyInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const floor = 50n * 10n ** BigInt(state.hello.capital.quote_scale); // skip dust-sized orders
  const orders: BuyInput[] = [];
  let cashLeft = (state.cash * 995n) / 1000n;
  for (const symbol of want) {
    if (state.positions.has(symbol) || state.close(symbol) === null) continue;
    const byWeight = BigInt(Math.floor(weight * Number(state.equity)));
    const room = state.weightRoom(symbol);
    let amount = byWeight < room ? byWeight : room;
    if (amount > cashLeft) amount = cashLeft;
    if (amount < minNotional || amount < floor) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cashLeft -= amount;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    const local = batch.seq - state.warmupBars; // bar index inside the scored window

    // Bank the fills this batch reports: trade count, activity clock, stop references.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      trades++;
      lastTradeBar = local;
      if (fill.side === 'buy') {
        entryPrice.set(fill.symbol, Number(BigInt(fill.price)));
        peakClose.set(fill.symbol, Number(BigInt(fill.price)));
      } else {
        entryPrice.delete(fill.symbol);
        peakClose.delete(fill.symbol);
      }
    }

    // Record this bar's closes and update peaks.
    for (const { symbol } of state.hello.symbols) {
      const h = closes.get(symbol) ?? [];
      const c = state.close(symbol);
      h.push(c === null ? (h[h.length - 1] ?? 0) : Number(c));
      closes.set(symbol, h);
      if (state.positions.has(symbol)) {
        peakClose.set(symbol, Math.max(peakClose.get(symbol) ?? 0, h[h.length - 1]!));
      }
    }
    if (state.warmingUp) return [];

    // Opening probe when there was no warm-up to rank on.
    if (!probed) {
      probed = true;
      if (state.warmupBars === 0 && state.positions.size === 0) {
        return buys(state, PROBE_SYMBOLS, PROBE_WEIGHT);
      }
    }

    // Stops first: a broken position leaves now, whatever the rebalance calendar says.
    const stops: OrderInput[] = [];
    for (const [symbol, position] of state.positions) {
      const h = closes.get(symbol)!;
      const close = h[h.length - 1]!;
      const entry = entryPrice.get(symbol);
      const peak = peakClose.get(symbol);
      if ((entry !== undefined && close < entry * (1 - STOP_FROM_ENTRY)) ||
          (peak !== undefined && peak > 0 && close < peak * (1 - TRAIL_FROM_PEAK))) {
        stops.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    if (stops.length > 0) {
      entering = null;
      return stops;
    }

    // Buys deferred from a rebalance whose sells have now filled and landed in cash.
    if (entering !== null) {
      const { want, weight } = entering;
      entering = null;
      return buys(state, want, weight);
    }

    const firstRebalance = state.warmupBars > 0 ? 0 : FIRST_REBALANCE;
    const isRebalance = local >= firstRebalance && (local - firstRebalance) % REBALANCE_EVERY === 0;
    const needActivity = local >= firstRebalance && local <= 62 && trades < 10 &&
      (local - lastTradeBar >= FORCE_GAP_BARS || (local >= 44 && trades < 8 && local - lastTradeBar >= 4));
    if (!isRebalance && !needActivity) return [];

    // Rank the universe; breadth (names with positive score and trend up) sets the regime.
    const scores = new Map<string, number>();
    for (const { symbol } of state.hello.symbols) {
      const s = score(symbol);
      if (s !== null) scores.set(symbol, s);
    }
    const ranked = [...scores.keys()].sort((a, b) => scores.get(b)! - scores.get(a)!);
    if (ranked.length === 0) return [];
    const passing = ranked.filter((s) => scores.get(s)! > 0 && trendUp(s));
    const breadth = passing.length;
    let slots = 0;
    let weight = 0.25;
    if (breadth >= 5) { slots = 4; weight = 0.25; }
    else if (breadth >= 3) { slots = 4; weight = 0.21; }
    else if (breadth >= 1) { slots = 2; weight = 0.15; }
    let want = passing.slice(0, slots);

    // Hysteresis: keep an incumbent near the cutoff instead of paying to swap it out.
    for (const symbol of state.positions.keys()) {
      if (want.includes(symbol)) continue;
      const rank = ranked.indexOf(symbol);
      if (rank >= 0 && rank < slots + HYSTERESIS_RANKS && scores.get(symbol)! > HYSTERESIS_FLOOR) {
        const replaceable = [...want].reverse().find((s) => !state.positions.has(s));
        if (replaceable !== undefined) want[want.indexOf(replaceable)] = symbol;
        else if (want.length < slots) want.push(symbol);
      }
    }

    // Forced activity: rotate the weakest holding into the best outsider, or open the
    // top two names when flat, so the trade-count guardrail is met with real rotation.
    if (needActivity && !isRebalance) {
      const outsiders = ranked.filter((s) => !state.positions.has(s));
      if (state.positions.size > 0 && outsiders.length > 0) {
        const weakest = [...state.positions.keys()]
          .sort((a, b) => (scores.get(a) ?? -9) - (scores.get(b) ?? -9))[0]!;
        want = [outsiders[0]!, ...[...state.positions.keys()].filter((s) => s !== weakest)];
      } else if (state.positions.size === 0) {
        want = ranked.slice(0, 2);
        weight = Math.max(weight, 0.15);
      }
    }

    const sells: OrderInput[] = [...state.positions]
      .filter(([symbol]) => !want.includes(symbol))
      .map(([symbol, p]) => ({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }));
    if (sells.length > 0) {
      entering = { want, weight };
      return sells;
    }
    return buys(state, want, weight);
  },
});
