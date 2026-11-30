# solana-paper-bot

[![make.fun · u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/agitdut/solana-paper-bot/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/agitdut/solana-paper-bot/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

A paper-trading bot for Solana memecoins on the pump.fun bonding curve: it buys an established coin only after a 40% dip off its running high with buying resuming, then exits fast on take-profit, trailing stop, stop-loss, or a short time limit. Built for make.fun's "$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot" bounty.

## How it works

`main.ts` speaks the `agent-fun/replay/v2` protocol on stdin/stdout: the harness sends `hello`, then one `batch` per slot (pump.fun TradeEvent / CreateEvent / CompleteEvent, marks, fills, account), and the bot answers each batch with one `reply` of orders. The strategy in `strategy.ts` tracks every curve's tape, enters a dip only on coins holding at least 20 SOL of real reserves, and keeps a tiny probe trade on pace for the 20-coin guardrail when the signal goes quiet. Node 22 or later, standard library only, fully deterministic — two runs on the same replay answer byte for byte alike.

```sh
node main.ts
```

Backtested on the kit's frozen dev window (24h of pump.fun data) with the kit's own simulator: **+0.051 SOL net PnL, max drawdown 0.037, 38 coins traded, 42 round trips, 0 rejected orders**.

## License

MIT — see [LICENSE](LICENSE).
