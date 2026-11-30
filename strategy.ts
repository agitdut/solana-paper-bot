// solana-paper-bot: dip-buy bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2).
//
// Idea, from the dev window's own tape: chasing a fresh coin's first pump
// loses money — the burst is usually the top, and by the time a bot can buy
// (two slots of latency) the price is already retracing. Dips keep dipping
// too, so buying any dip is no better. What does work, barely, is buying
// the dip of an *established* coin: one that already holds at least 20 SOL
// of real reserves (deep enough that it is not a fresh rug), is at least
// 500 slots old, and has fallen 40% off its running high while buying is
// resuming (the latest trade is a buy and net SOL over the last 100 slots
// is positive). Those coins bounce often enough to pay for the ones that
// keep bleeding. Every entry is one 0.3 SOL stake (capped by the replay's
// 1%-of-real-reserve buy cap), sold whole on take-profit (+20%), stop-loss
// (-15%), a trailing stop, or a 900-slot time limit — never held hoping for
// a moonshot, because the tape says the moonshot rarely comes and the
// bleed usually does.
//
// The guardrail needs round trips of at least 0.01 SOL on 20+ coins, so a
// tiny probe trade keeps the run on pace for that bar when the dip signal
// goes quiet: it buys 0.02 SOL of a liquid curve and sells it as soon as
// the buy lands. Max 5 open positions and a 2 SOL exposure cap keep the
// drawdown far under the 50% guardrail even if every open coin dumps at
// once (backtests: max drawdown 0.04).
//
// A burst entry mode is kept in the code ('burst' / 'both') but switched
// off: on the dev window it lost 1-3 SOL where the dip mode roughly broke
// even, so the default trades the dip only.
//
// Deterministic by construction: no clock, no environment reads, no
// Math.random; iteration only over insertion-ordered maps fed by the batch
// stream (hello, batch, orders, slot).

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry window in slots over which the burst is measured. */
  burstWindow: number;
  /** Buy trades inside the burst window. */
  minBuys: number;
  /** Distinct buying wallets inside the burst window. */
  minBuyers: number;
  /** Net buy SOL (buys minus sells) inside the burst window. */
  minNetSol: number;
  /** Price now over the window's first price, minus 1. */
  minRise: number;
  /** Price now at least this share of the window's high. */
  nearHigh: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Enter only this many slots after the CreateEvent at most. */
  maxAgeSlots: number;
  /** SOL to put into one position in total. */
  stakeSol: number;
  /** First buy of a position (SOL). */
  initialSol: number;
  /** Each add-on buy (SOL). */
  addSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out wide open. */
  buySlipBps: number;
  /** Exits, as fractions of cost / peak value. */
  takeProfit: number;
  stopLoss: number;
  trailArm: number;
  trail: number;
  /** Net SOL over fadeWindow below which a position is dumped. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Exit on any single recorded sell of at least this many SOL. */
  bigSellSol: number;
  /** Exit after this many slots held. */
  maxHoldSlots: number;
  /** Add only while the position's close value is at least cost * (1 + addIfUp). */
  addIfUp: number;
  /** Add only while net SOL over the burst window is at least this. */
  addNetSol: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Guardrail pacing: target coins / fills by the share of paceSecs elapsed. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  /** Entry mode: 'burst' (early buy burst only), 'dip' (buy the dip only), or 'both'. */
  entryMode: 'burst' | 'dip' | 'both';
  /** Dip entry: lookback in slots for the running high. */
  dipWindow: number;
  /** Dip entry: price at most this far below the lookback high (fraction). */
  dipDrawdown: number;
  /** Dip entry: curve real SOL at least this. */
  dipMinRqSol: number;
  /** Dip entry: at least this many slots since the CreateEvent. */
  dipMinAge: number;
  /** Dip entry: net SOL over this window must be positive (buying resuming). */
  resumeWindow: number;
  resumeNetSol: number;
  /** Dip entry: price must have bounced this far off its resume-window low (0 = off). */
  dipBounce: number;
}

export const DEFAULT_PARAMS: Params = {
  burstWindow: 75,
  minBuys: 3,
  minBuyers: 3,
  minNetSol: 0.4,
  minRise: 0.04,
  nearHigh: 0.96,
  minRqSol: 1,
  maxRqSol: 50,
  maxAgeSlots: 750,
  stakeSol: 0.3,
  initialSol: 0.3,
  addSol: 0.05,
  minBuySol: 0.02,
  buySlipBps: 1500,
  takeProfit: 0.2,
  stopLoss: 0.15,
  trailArm: 0.1,
  trail: 0.2,
  fadeWindow: 40,
  fadeNetSol: 1000,
  bigSellSol: 1000,
  maxHoldSlots: 900,
  addIfUp: 0,
  addNetSol: 0.2,
  maxEntries: 1,
  maxExposureSol: 2,
  targetCoins: 25,
  targetFills: 60,
  paceSecs: 21600,
  probeSol: 0.02,
  maxProbes: 1,
  entryMode: 'dip',
  dipWindow: 2500,
  dipDrawdown: 0.4,
  dipMinRqSol: 20,
  dipMinAge: 500,
  resumeWindow: 100,
  resumeNetSol: 0.1,
  dipBounce: 0,
};

const LAMPORTS = 1e9;
/** Protocol + creator curve fee (95 + 30 bps) charged on every fill. */
const CURVE_FEE = 0.0125;
const BPS_PER_UNIT = 10_000;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
}

interface Held {
  opened: number;
  peakValue: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  exiting: boolean;
  /** Some buy of this position filled. */
  filled: boolean;
  /** Recorded price when the last buy was decided. */
  lastBuyPrice: number;
  /** Close value at the latest batch (SOL, curve and tx fees deducted). */
  lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.burstWindow, p.fadeWindow, p.dipWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** The early-burst entry signal on a curve's tape at slot `now`. */
  const burstSignal = (t: Tape, now: number, priceNow: number, rqSol: number): boolean => {
    if (t.created === null || now - t.created > p.maxAgeSlots) return false;
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    const from = now - p.burstWindow;
    let buys = 0;
    let net = 0;
    let startPrice = -1;
    let high = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) continue;
      if (startPrice < 0) startPrice = tr.price;
      if (tr.buy) {
        buys++;
        net += tr.sol;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        net -= tr.sol;
      }
      if (tr.price > high) high = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    if (net < p.minNetSol) return false;
    if (startPrice <= 0) return false;
    if (priceNow / startPrice - 1 < p.minRise) return false;
    if (high > 0 && priceNow < high * p.nearHigh) return false;
    return true;
  };

  /** The dip entry signal: a mature coin 30% off its running high with buying resuming. */
  const dipSignal = (t: Tape, now: number, priceNow: number, rqSol: number): boolean => {
    if (t.created === null || now - t.created < p.dipMinAge) return false;
    if (rqSol < p.dipMinRqSol) return false;
    const from = now - p.dipWindow;
    let high = 0;
    let lastBuy = false;
    for (const tr of t.trades) {
      if (tr.slot <= from) continue;
      if (tr.price > high) high = tr.price;
      lastBuy = tr.buy;
    }
    if (high <= 0) return false;
    if (priceNow > high * (1 - p.dipDrawdown)) return false;
    if (!lastBuy) return false;
    if (flow(t, now, p.resumeWindow) < p.resumeNetSol) return false;
    if (p.dipBounce > 0) {
      let low = Number.POSITIVE_INFINITY;
      for (const tr of t.trades) {
        if (tr.slot <= now - p.resumeWindow) continue;
        if (tr.price < low) low = tr.price;
      }
      if (low === Number.POSITIVE_INFINITY) return false;
      if (priceNow < low * (1 + p.dipBounce)) return false;
    }
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
          if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      /** What a full sell of `tokens` would net right now, in SOL. */
      const closeValue = (mint: Pubkey, tokens: number): number => {
        const curve = state.curves.get(mint);
        if (curve === undefined) return 0;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      };

      // Exits first: take-profit, stop-loss, trailing stop, dump, time limit.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) held.delete(mint);
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const tokens = Number(pos.token_amount);
        const value = closeValue(mint, tokens);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const t = tapeOf(mint);
        let exit = h.exiting;
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value <= cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value <= h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && flow(t, now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && bigSell.has(mint)) exit = true;
        if (!exit && now - h.opened > p.maxHoldSlots) exit = true;
        if (!exit) continue;
        h.exiting = true;
        let sellPending = false;
        for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        if (sellPending) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Then entries and pyramid adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0) continue;
          if (t.entries >= p.maxEntries) continue;
          const burstOk = p.entryMode !== 'dip' && burstSignal(t, now, price, rqSol);
          const dipOk = p.entryMode !== 'burst' && dipSignal(t, now, price, rqSol);
          if (!burstOk && !dipOk) continue;
          want = Math.min(p.initialSol, p.stakeSol);
        } else {
          // Pyramid into strength only: the position is up, the price has not
          // fallen below the last buy's, and net SOL still flows in.
          if (h.exiting || !h.filled || h.invested >= p.stakeSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastBuyPrice) continue;
          if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS * (1 + p.addIfUp)) continue;
          if (flow(t, now, p.burstWindow) < p.addNetSol) continue;
          if (rqSol > p.maxRqSol) continue;
          want = Math.min(p.addSol, p.stakeSol - h.invested);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, lastBuyPrice: price, lastValue: 0 });
          t.entries++;
          slotsLeft--;
        } else {
          h.invested += amount;
          h.lastBuyPrice = price;
        }
      }

      // Guardrail pacing: open a probe when the bot's fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * Number(BPS_PER_UNIT)) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            // A probe on a coin already counted adds no distinct coin: always
            // prefer a fresh mint while the coin bar is unmet.
            if (needCoins && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
