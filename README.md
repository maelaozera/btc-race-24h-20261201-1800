[![make.fun](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/maelaozera/btc-race-24h-20261201-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/maelaozera/btc-race-24h-20261201-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)

# Dip Hunter — BTC Race 24h

A two-tier dip-buying bot for the [BTC Race 24h bounty](https://make.fun/bounty/btc-race-24h-20261201-1800) on make.fun. It trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute on-chain bars with $1,000 of paper money — no real money is traded.

## Strategy

Long only, one position at a time, full-size entries (all cash):

- **Tier 1 — dip-buy in an uptrend.** Buy when the close is at least 65 bps below the highest high of the last 61 bars while the close sits above the 240-bar simple moving average. Exit at +350 bps take-profit, −80 bps stop-loss, a trailing stop 120 bps under the running peak (armed at +150 bps), or after 1,440 bars.
- **Tier 2 — crash catcher.** Buy when the close is at least 275 bps below the highest high of the last 61 bars, whatever the trend says. Exit at +400 bps take-profit, −250 bps stop-loss, the same trailing stop, or after 480 bars.
- After any sell, wait 10 bars before a new entry; never open a position in the last 61 bars of the window.

Orders fill at the next bar's open and pay the replay's 4 bps fee, 2 bps slippage and pool price impact; every order caps slippage at 150 bps from the close it was decided on.

## Dev-window result (grade-local, kit's frozen 24h dev window)

| | Net PnL | Trades | Max drawdown |
|---|---|---|---|
| Dip Hunter | **+$34.41** | 2 (1 round trip) | 0.80% |
| momentum (baseline) | +$29.67 | 1 | 1.94% |
| buy-and-hold (baseline) | +$25.26 | 1 | 1.94% |
| hold-cash (baseline) | $0.00 | 0 | 0.00% |
| rsi-bollinger (baseline) | −$14.90 | 13 | 2.30% |
| adx-momentum (baseline) | −$40.00 | 28 | 5.25% |
| ema-cross (baseline) | −$107.37 | 72 | 11.43% |

Dev PnL is above $0, so the entry passes the dev gate and races. The dev window never counts toward the ranking — only the 24h race window after the deadline does.

## Run

The entry point is `main.ts` (Node 22, standard library only, no dependencies). It speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout: one `hello`, one `batch` per minute, then `done`, answering every batch with exactly one reply. It is deterministic — no clock, no network, no randomness — so two runs on the same data produce the same orders.

Grade it locally with the kit:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```

## License

MIT — see [LICENSE](LICENSE).
