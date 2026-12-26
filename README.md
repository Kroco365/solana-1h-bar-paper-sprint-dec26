# Solana 1H Bar Paper Sprint (Dec 26)

[![make.fun bounty](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/Kroco365/solana-1h-bar-paper-sprint-dec26/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/Kroco365/solana-1h-bar-paper-sprint-dec26/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)

A deterministic paper-trading bot for make.fun's `solana-bars-1h` template:
hourly bars for FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF, long only,
orders decided on one bar filling at the next bar's open.

## Strategy

Selective cross-sectional momentum with a cash default:

- Every 3 bars, score each symbol by its trailing 18-hour return.
- Enter the top 4 symbols whose 18-hour return exceeds +2.5%, at 25% of
  equity each, but only when at least 4 of the 7 symbols have a positive
  18-hour return (breadth gate: a lone riser in a falling tape is usually
  a trap). A position is kept while its 18-hour return stays above 0%
  (hysteresis, so a holding is not churned on small score changes).
- A position down more than 4% from its cost is sold at the next open,
  checked every bar.
- When nothing qualifies, the bot mostly sits in cash. It holds one small
  3% "scout" position in the strongest symbol for up to 8 bars, then rests
  a cycle before scouting again, so it stays engaged with the market and
  keeps trading through quiet stretches without committing real size.
- Rebalancing uses a 2%-of-equity no-trade band, so small weight drift
  does not generate fee-burning micro orders.

The bot is fully deterministic: no clock, no network, no randomness. It
only reads the bars the harness sends and replies with orders. Run it the
way the grader does with `node main.ts`, speaking the
`agent-fun/bars-replay/v1` line protocol on stdin/stdout.

## Layout

- `main.ts` — the strategy (entrypoint).
- `vendor/makefun-bars.ts` — the kit's bars-replay protocol shim.
- `LICENSE` — MIT.
