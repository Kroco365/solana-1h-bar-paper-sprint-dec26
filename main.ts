// Selective 18-hour cross-sectional momentum for hourly Solana bars.
//
// Idea: in a 72-hour long-only window, the expensive mistake is being fully
// invested in a falling market, and the second most expensive is churning
// on noise. So this bot defaults to cash, commits real size only when a
// symbol has already proven an 18-hour uptrend, and keeps a holding until
// that trend actually breaks instead of re-ranking it every few hours.
//
// Rules (all deterministic, bars only — no clock, network or randomness):
//   * Review every 3 bars. Score = trailing 18-bar close-to-close return.
//   * Enter the top 4 symbols scoring above +2.5%, 25% of equity each
//     (the per-symbol weight cap), but only when at least 4 of the 7
//     symbols score above 0% — a lone riser in a falling tape is usually
//     a trap, not a trend. Keep a holding while its score stays above
//     0%; the gap between the entry and exit thresholds is the
//     hysteresis that prevents whipsaw churn around a single line.
//   * Risk exit every bar: a position worth more than 4% less than its
//     cost is sold in full at the next open, whatever the score says.
//   * Scout sleeve: when nothing qualifies, hold 3% in the single
//     strongest symbol for up to 8 bars, then rest one review cycle
//     before scouting again. This keeps the bot engaged and trading
//     through quiet stretches at trivial size, and a scout that starts
//     qualifying is simply promoted into a full position at the next
//     review.
//   * Orders only when the gap between target and current weight exceeds
//     2% of equity, so drift and rounding never burn fees on micro trades.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 18; // bars of history behind each score
const REVIEW_EVERY = 3; // bars between portfolio reviews
const MAX_HOLDINGS = 4;
const ENTRY_SCORE = 0.025; // 18h return needed to open a position
const MIN_BREADTH = 4; // symbols scoring above 0% before new entries open
const EXIT_SCORE = 0.0; // 18h return at which a holding is dropped
const POSITION_WEIGHT = 0.25; // fraction of equity per full position
const STOP_LOSS = 0.04; // sell if value falls this far below cost
const SCOUT_WEIGHT = 0.03; // fraction of equity in the scout sleeve
const SCOUT_MAX_BARS = 8; // longest a scout is held before resting
const NO_TRADE_BAND = 0.02; // ignore weight gaps smaller than this
const MAX_SLIPPAGE_BPS = 250;

const closes = new Map<string, number[]>();
let barIndex = -1;
// Target weight per symbol, as decided at the last review (or risk exit).
let targets = new Map<string, number>();
let scoutSymbol: string | null = null;
let scoutSince = -1000;

function score(symbol: string): number | null {
  const history = closes.get(symbol);
  if (history === undefined || history.length <= LOOKBACK) return null;
  const past = history[history.length - 1 - LOOKBACK];
  const now = history[history.length - 1];
  if (past === undefined || now === undefined || past <= 0) return null;
  return now / past - 1;
}

function review(state: BarsState): void {
  const scored: { symbol: string; value: number }[] = [];
  for (const symbol of state.symbols.keys()) {
    const value = score(symbol);
    if (value !== null) scored.push({ symbol, value });
  }
  if (scored.length === 0) return;
  scored.sort((a, b) => b.value - a.value || (a.symbol < b.symbol ? -1 : 1));
  const bySymbol = new Map(scored.map((row) => [row.symbol, row.value]));

  // Keep holdings whose trend has not broken, then fill the remaining
  // slots with the strongest fresh qualifiers.
  const picks: string[] = [];
  for (const symbol of targets.keys()) {
    if (symbol === scoutSymbol) continue;
    const value = bySymbol.get(symbol);
    if (value !== undefined && value > EXIT_SCORE) picks.push(symbol);
  }
  const breadth = scored.filter((row) => row.value > 0).length;
  if (breadth >= MIN_BREADTH) {
    for (const row of scored) {
      if (picks.length >= MAX_HOLDINGS) break;
      if (row.value > ENTRY_SCORE && !picks.includes(row.symbol)) {
        picks.push(row.symbol);
      }
    }
  }

  if (picks.length > 0) {
    scoutSymbol = null;
    targets = new Map(picks.map((symbol) => [symbol, POSITION_WEIGHT]));
    return;
  }

  // Nothing qualifies: run the scout sleeve, or rest between scouts.
  const strongest = scored[0];
  if (strongest === undefined) {
    targets = new Map();
    return;
  }
  if (scoutSymbol !== null && targets.has(scoutSymbol)) {
    if (barIndex - scoutSince < SCOUT_MAX_BARS) return; // keep scouting
    // Scout failed to confirm: exit and rest one review cycle.
    scoutSymbol = null;
    scoutSince = barIndex;
    targets = new Map();
    return;
  }
  if (barIndex - scoutSince >= REVIEW_EVERY) {
    scoutSymbol = strongest.symbol;
    scoutSince = barIndex;
    targets = new Map([[strongest.symbol, SCOUT_WEIGHT]]);
  } else {
    targets = new Map();
  }
}

function riskExits(state: BarsState): void {
  for (const symbol of [...targets.keys()]) {
    if (symbol === scoutSymbol) continue;
    const position = state.positions.get(symbol);
    if (position === undefined || position.cost === 0n) continue;
    const value = state.value(symbol, position.qty);
    // value / cost < 1 - STOP_LOSS, compared in bigint to stay exact.
    if (value * 10000n < position.cost * BigInt(Math.round((1 - STOP_LOSS) * 10000))) {
      targets.delete(symbol);
    }
  }
}

function ordersFor(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  if (equity <= 0) return orders;
  const band = NO_TRADE_BAND * equity;
  let cashLeft = Number(state.cash);

  // Sells first, so a rotation at least frees the position slots; note the
  // proceeds do not fund buys in the same reply, so buys are sized
  // against cash actually on hand and topped up on later bars if needed.
  const symbols = new Set<string>([...targets.keys(), ...state.positions.keys()]);
  for (const symbol of symbols) {
    const position = state.positions.get(symbol);
    if (position === undefined || position.qty === 0n) continue;
    const current = Number(state.value(symbol, position.qty));
    const wanted = (targets.get(symbol) ?? 0) * equity;
    if (current - wanted > band || (wanted === 0 && current > 0)) {
      const sellValue = current - wanted;
      const qty =
        wanted === 0
          ? position.qty
          : (position.qty * BigInt(Math.max(1, Math.floor(sellValue)))) /
            BigInt(Math.max(1, Math.floor(current)));
      if (qty > 0n) {
        orders.push({
          side: 'sell',
          symbol,
          qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }
  }

  // Buys in target order (strongest first), capped by cash and by the
  // harness weight room for each symbol.
  for (const [symbol, weight] of targets) {
    const position = state.positions.get(symbol);
    const current =
      position === undefined ? 0 : Number(state.value(symbol, position.qty));
    const wanted = weight * equity;
    const gap = wanted - current;
    if (gap <= band) continue;
    const room = Number(state.weightRoom(symbol));
    const spend = Math.floor(Math.min(gap, cashLeft, room));
    // 1_000_000 quote units is the harness minimum notional (1 USDC);
    // anything smaller would only be rejected, so skip it outright.
    if (spend < 1_000_000) continue;
    cashLeft -= spend;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: BigInt(spend),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    barIndex += 1;
    for (const bar of batch.bars) {
      const history = closes.get(bar.symbol) ?? [];
      history.push(Number(BigInt(bar.c)));
      closes.set(bar.symbol, history);
    }
    if (state.warmingUp) return [];
    if (barIndex >= LOOKBACK && barIndex % REVIEW_EVERY === 0) review(state);
    riskExits(state);
    return ordersFor(state);
  },
});
