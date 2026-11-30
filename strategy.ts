// Tidepool: a two-tier launch bot for the pump.fun bonding-curve replay.
//
// The market this replays is a launch lottery: ~50 new coins an hour, a handful ever run
// several multiples, the rest fade. Fees are the enemy — 1.25% of size on every side plus a
// flat 105k lamports per order — so the bot only pays to trade when the launch itself looks
// clean, and it buys time on the few coins it holds by exiting fast on losers.
//
// Two tiers share one launch filter, split by size and by pace:
//  - Main tier: the cleanest launches (exactly two distinct non-creator buyers in the first
//    three slots, a real creator buy, real SOL in [1, 30]) get a full 0.10 SOL stake and
//    room to run: half out at +25%, the rest rides to +50% or a trailing stop.
//  - Filler tier: cheaper launches (two or three buyers, real SOL >= 0.30) get a minimum
//    0.01 SOL stake, only while the bot's own coin count lags the pace needed to clear the
//    20-coin guardrail (26 coins per 6-hour window). Filler exits fast; its job is the
//    guardrail, not the PnL, and a filler coin that runs still pays.
// A launch the creator dumps on is never touched, and a position whose creator sells after
// entry is closed at once.
//
// Everything is a pure function of the batches: no clock, no randomness, no I/O, iteration
// only over insertion-ordered maps fed by the batch stream, so the two graded executions
// produce byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Main tier: most slots after creation a first buy may still be decided. */
  mainMaxAge: number;
  /** Main tier: distinct non-creator buyers required at decision time. */
  mainBuyers: number;
  /** Main tier: most distinct non-creator buyers allowed (more = a bundled launch). */
  mainMaxBuyers: number;
  /** Main tier: trades seen before entry. */
  mainMinTrades: number;
  /** Main tier: creator's own buys in the create slot, lamports. */
  mainMinDevBuy: bigint;
  mainMaxDevBuy: bigint;
  /** Main tier: real SOL reserve window at entry, lamports. */
  mainMinReal: bigint;
  mainMaxReal: bigint;
  /** Main tier: stake per coin, lamports. */
  mainStake: bigint;
  /** Filler tier: most slots after creation a buy may still be decided. */
  fillMaxAge: number;
  /** Filler tier: distinct non-creator buyers, min and max. */
  fillMinBuyers: number;
  fillMaxBuyers: number;
  /** Filler tier: trades seen before entry. */
  fillMinTrades: number;
  /** Filler tier: real SOL reserve floor at entry, lamports. */
  fillMinReal: bigint;
  /** Filler tier: stake per coin, lamports (the 0.01 SOL round-trip minimum). */
  fillStake: bigint;
  /** Filler tier: most filler positions open at once. */
  fillMaxOpen: number;
  /** Main tier: most main positions open at once. */
  mainMaxOpen: number;
  /** Guardrail pace: coins to have traded per window of block time. */
  paceCoins: number;
  paceWindowSecs: number;
  /** Exits, as fractions of cost (basis points over 10000). */
  partialBps: number;
  partialPartBps: number;
  takeProfitBps: number;
  stopBps: number;
  stopAfterPartialBps: number;
  trailArmBps: number;
  trailBps: number;
  /** Main tier: soft hold limit (slots) — exit past it unless up at least holdIfUpBps. */
  mainSoftHold: number;
  holdIfUpBps: number;
  /** Main tier: hard hold limit (slots), exit whatever the price. */
  mainHardHold: number;
  /** Filler tier: hold limit (slots). */
  fillHold: number;
  /** Exit when the coin has not traded for this many slots. */
  staleSlots: number;
  /** Slippage allowed on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Smallest buy worth sending, lamports. */
  minBuy: bigint;
  /** Never open a new position while free cash is below this, lamports. */
  cashReserve: bigint;
}

export const DEFAULT_PARAMS: Params = {
  mainMaxAge: 3,
  mainBuyers: 2,
  mainMaxBuyers: 2,
  mainMinTrades: 3,
  mainMinDevBuy: 100_000_000n,
  mainMaxDevBuy: 2_500_000_000n,
  mainMinReal: 1_000_000_000n,
  mainMaxReal: 30_000_000_000n,
  mainStake: 100_000_000n,
  fillMaxAge: 30,
  fillMinBuyers: 2,
  fillMaxBuyers: 3,
  fillMinTrades: 2,
  fillMinReal: 300_000_000n,
  fillStake: 10_000_000n,
  fillMaxOpen: 2,
  mainMaxOpen: 3,
  paceCoins: 30,
  paceWindowSecs: 21_600,
  partialBps: 2500,
  partialPartBps: 5000,
  takeProfitBps: 5000,
  stopBps: 800,
  stopAfterPartialBps: 500,
  trailArmBps: 2000,
  trailBps: 1500,
  mainSoftHold: 300,
  holdIfUpBps: 500,
  mainHardHold: 3000,
  fillHold: 60,
  staleSlots: 1500,
  buySlipBps: 1500,
  minBuy: 10_000_000n,
  cashReserve: 1_000_000_000n,
};

const BPS = 10_000n;
const FEE_BPS = 125n; // protocol 95 + creator 30

/** What selling `tokens` against (vq, vt) pays after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

interface Launch {
  mint: Pubkey;
  created: number;
  creator: Pubkey;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  devSold: boolean;
  lastTrade: number;
  done: boolean;
}

interface Open {
  opened: number;
  txPaid: bigint;
  peak: bigint;
  tookPartial: boolean;
  devSoldAtOpen: boolean;
  tier: 'main' | 'fill';
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Launch>();
  const open = new Map<Pubkey, Open>();
  const myCoins = new Set<Pubkey>();
  /** Tier a sent buy was meant for, by mint — read when its fill lands 2 slots later. */
  const buyTier = new Map<Pubkey, 'main' | 'fill'>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const launchOf = (mint: Pubkey): Launch => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        mint,
        created: -1,
        creator: '',
        devBuy: 0n,
        trades: 0,
        buyers: new Set(),
        bought: 0n,
        soldByOthers: 0n,
        devSold: false,
        lastTrade: -1,
        done: false,
      };
      coins.set(mint, c);
    }
    return c;
  };

  const pendingSide = (state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean => {
    for (const po of state.pending.values()) {
      if (po.order.mint === mint && po.order.side === side) return true;
    }
    return false;
  };

  /** Filler is on while the bot's own coin count lags the guardrail pace. */
  const fillerOn = (): boolean => {
    if (firstTime === null || lastTime === null) return false;
    const elapsed = Math.min(p.paceWindowSecs, Math.max(0, lastTime - firstTime));
    const due = Math.ceil((p.paceCoins * elapsed) / p.paceWindowSecs);
    return myCoins.size < due;
  };

  const mainFilter = (c: Launch, rq: bigint): boolean => {
    if (rq < p.mainMinReal || rq > p.mainMaxReal) return false;
    if (c.devBuy < p.mainMinDevBuy || c.devBuy > p.mainMaxDevBuy) return false;
    if (c.trades < p.mainMinTrades) return false;
    if (c.buyers.size < p.mainBuyers || c.buyers.size > p.mainMaxBuyers) return false;
    if (c.devSold) return false;
    if (c.bought > 0n && c.soldByOthers > c.bought) return false;
    return true;
  };

  const fillFilter = (c: Launch, rq: bigint): boolean => {
    if (rq < p.fillMinReal) return false;
    if (c.trades < p.fillMinTrades) return false;
    if (c.buyers.size < p.fillMinBuyers || c.buyers.size > p.fillMaxBuyers) return false;
    if (c.devSold) return false;
    if (c.bought > 0n && c.soldByOthers > c.bought) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const c = launchOf(e.mint);
          c.created = e.slot;
          c.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const c = launchOf(e.mint);
          const sol = BigInt(e.sol_amount);
          c.trades += 1;
          c.lastTrade = e.slot;
          if (e.is_buy) {
            c.bought += sol;
            if (e.user === c.creator && e.slot === c.created) c.devBuy += sol;
            else if (e.user !== c.creator) c.buyers.add(e.user);
          } else if (e.user === c.creator) {
            c.devSold = true;
          } else {
            c.soldByOthers += sol;
          }
        } else {
          const c = coins.get(e.mint);
          if (c !== undefined) c.done = true;
        }
      }

      // Fold fills: count my coins, charge tx fees to the position, drop harness closes.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          open.delete(f.mint);
          continue;
        }
        if (f.status === 'filled') {
          if (f.side === 'buy') myCoins.add(f.mint);
          const h = open.get(f.mint);
          if (h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
          if (f.side === 'buy' && h === undefined) {
            const tier = buyTier.get(f.mint) ?? 'fill';
            buyTier.delete(f.mint);
            open.set(f.mint, {
              opened: f.slot,
              txPaid: BigInt(f.tx_fee_lamports),
              peak: 0n,
              tookPartial: false,
              devSoldAtOpen: coins.get(f.mint)?.devSold ?? false,
              tier,
            });
          }
        }
      }
      // Drop positions the account no longer holds (sold, flattened, completed).
      for (const mint of [...open.keys()]) {
        if (!state.positions.has(mint) && !pendingSide(state, mint, 'buy') && !pendingSide(state, mint, 'sell')) {
          open.delete(mint);
          const c = coins.get(mint);
          if (c !== undefined) c.done = true;
        }
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));

      // Exits first.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (pendingSide(state, mint, 'sell')) continue;
        let h = open.get(mint);
        if (h === undefined) {
          h = {
            opened: state.slot,
            txPaid: tx,
            peak: 0n,
            tookPartial: false,
            devSoldAtOpen: coins.get(mint)?.devSold ?? false,
            tier: 'fill',
          };
          open.set(mint, h);
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
        const value = sellValue(pos.token_amount, vq, vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.peak) h.peak = value;
        const c = coins.get(mint);
        let exit = false;
        if (basis > 0n) {
          if (!h.tookPartial && value * BPS >= basis * (BPS + BigInt(p.partialBps))) {
            const part = (pos.token_amount * BigInt(p.partialPartBps)) / BPS;
            if (part > 0n && part < pos.token_amount) {
              orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
              h.tookPartial = true;
              h.peak = 0n;
              continue;
            }
          }
          if (value * BPS >= basis * (BPS + BigInt(p.takeProfitBps))) exit = true;
          const stop = h.tookPartial ? BigInt(p.stopAfterPartialBps) : BigInt(p.stopBps);
          if (value * BPS <= basis * (BPS - stop)) exit = true;
          if (h.peak * BPS >= basis * (BPS + BigInt(p.trailArmBps)) && value * BPS <= h.peak * (BPS - BigInt(p.trailBps))) exit = true;
        }
        if (c !== undefined) {
          if (p.fillHold > 0 && h.tier === 'fill' && state.slot - h.opened >= p.fillHold) exit = true;
          if (h.tier === 'main') {
            if (state.slot - h.opened >= p.mainHardHold) exit = true;
            else if (state.slot - h.opened >= p.mainSoftHold && value * BPS < basis * (BPS + BigInt(p.holdIfUpBps))) exit = true;
            if (state.slot - c.lastTrade >= p.staleSlots) exit = true;
          }
          if (c.devSold && !h.devSoldAtOpen) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (c !== undefined) c.done = true;
      }

      // Entries.
      let free = state.freeCashLamports();
      let mainOpen = 0;
      let fillOpen = 0;
      for (const h of open.values()) {
        if (h.tier === 'main') mainOpen++;
        else fillOpen++;
      }
      const allowFill = fillerOn();
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.created < 0) continue;
        const age = state.slot - c.created;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingSide(state, c.mint, 'buy') || pendingSide(state, c.mint, 'sell')) continue;
        if (open.has(c.mint) || state.positions.has(c.mint)) continue;
        const rq = curve.real_quote_reserves;
        let tier: 'main' | 'fill' | null = null;
        let stake = 0n;
        if (age <= p.mainMaxAge && mainOpen < p.mainMaxOpen && mainFilter(c, rq)) {
          tier = 'main';
          stake = p.mainStake;
        } else if (allowFill && age <= p.fillMaxAge && fillOpen < p.fillMaxOpen && fillFilter(c, rq)) {
          tier = 'fill';
          stake = p.fillStake;
        }
        if (tier === null) {
          if (age > p.fillMaxAge) c.done = true;
          continue;
        }
        const maxBuy = state.maxBuyLamports(c.mint);
        let amount = stake < maxBuy ? stake : maxBuy;
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuy || free < p.cashReserve) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
        buyTier.set(c.mint, tier);
        free -= amount + tx;
        if (tier === 'main') mainOpen++;
        else fillOpen++;
      }
      return orders;
    },
  };
}
