// solana-paper-bot: a dip-buy paper-trading bot for the pump.fun replay
// (agent-fun/replay/v2). It reads hello, batch and done lines on stdin and
// answers each batch with one reply of orders on stdout. Run it with:
//
//   node main.ts
//
// The strategy lives in strategy.ts: it buys an established coin only after
// a 40% dip off its running high with buying resuming, then exits fast on
// take-profit, trailing stop, stop-loss or a short time limit. Node 22 or
// later, standard library only, fully deterministic — two runs on the same
// replay answer byte for byte alike.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
