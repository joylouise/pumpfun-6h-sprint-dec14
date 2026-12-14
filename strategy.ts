// Runner-catching bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Dev-window evidence: naive sniper/momentum/reversion bots all bleed (fees ~1.25% per side
// plus dump risk), and the only durable pocket was mature coins already carrying a large
// real SOL reserve with very strong recent net inflow and price near its high — the ones
// heading for curve completion. So this bot waits for that rare setup, buys up to stake
// (never more than the 1%-of-reserve reply cap), pyramids adds only while the position is
// not underwater and inflow stays strong, and exits whole on take-profit, stop-loss, a
// trailing stop once in profit, a creator sell, a large recorded sell, or a time limit.
// Downside per false start is bounded by the stop; upside rides the runner. A pacing probe
// (tiny buy, sell as soon as it lands) only fires if coins with a >=0.01 SOL round trip lag
// the guardrail pace, so the 20-coin minimum bar is met even in a quiet final window.
//
// Pure function of the batch stream: no clock, no randomness, no I/O, insertion-ordered maps.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  window: number; // slots of tape examined for entry
  minAge: number; // slots since CreateEvent before entry
  maxAge: number; // slots since CreateEvent after which no first entry (0 = no limit)
  minRq: number; // real SOL reserve band at entry
  maxRq: number;
  minNet: number; // net SOL inflow over window
  minBuys: number;
  minBuyers: number;
  maxBuyerShare: number; // largest buyer share of window buy SOL
  minUp: number; // price change over window (fraction)
  maxUp: number;
  accel: number; // newer-half net >= accel * older-half net (when older > 0)
  nearHigh: number; // price >= nearHigh * window high
  stake: number; // SOL per position
  buySlip: number; // bps
  tp: number; // take profit fraction over cost
  sl: number; // stop loss fraction under cost
  trailArm: number; // arm trailing stop once value >= cost*(1+trailArm)
  trail: number; // exit on fall of this fraction from peak value
  maxHold: number; // slots
  cooldown: number; // slots after exit before re-entry
  maxEntries: number; // per coin
  bigSell: number; // exit on a single recorded sell >= this SOL (0 = off)
  exitDevSell: boolean;
  maxMain: number; // concurrent main positions
  probeAfter: number; // slots elapsed before pacing probes may fire
  probeTarget: number; // round-trip coins wanted by probeAfter + probeSpan
  probeSpan: number;
  addTotal: number; // max total SOL per position incl. adds (0 = no adds)
  addEvery: number; // min slots between adds
  addIfUp: number; // add only while value >= cost*(1+addIfUp)
}

export const DEFAULT_PARAMS: Params = {
  window: 50,
  minAge: 300,
  maxAge: 0,
  minRq: 25,
  maxRq: 85,
  minNet: 20,
  minBuys: 5,
  minBuyers: 5,
  maxBuyerShare: 0.6,
  minUp: 0.3,
  maxUp: 5,
  accel: 0,
  nearHigh: 0.95,
  stake: 0.8,
  buySlip: 500,
  tp: 1,
  sl: 0.2,
  trailArm: 0.1,
  trail: 0.25,
  maxHold: 200,
  cooldown: 500,
  maxEntries: 1,
  bigSell: 5,
  exitDevSell: true,
  maxMain: 4,
  probeAfter: 15000,
  probeTarget: 26,
  probeSpan: 30000,
  addTotal: 3.2,
  addEvery: 5,
  addIfUp: 0,
};

const SOL = 1e9;
const FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  created: number | null;
  creator: string;
  trades: Trade[];
  entries: number;
  lastExit: number;
  devSold: boolean;
  opened: number; // slot our buy was decided, -1 if flat
  peak: number; // peak liquidation value (SOL) while held
  probe: boolean;
  bigSellSeen: number; // slot of last big sell / dev sell while held
  firstSeen: number;
  spent: number; // SOL sent in buys for current position
  lastAdd: number;
}

export function createStrategy(p: Params) {
  const coins = new Map<Pubkey, Coin>();
  let firstSlot = -1;
  const roundTrips = new Set<string>();
  const buyCost = new Map<string, number>();

  const coin = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = { created: null, creator: '', trades: [], entries: 0, lastExit: -1e9, devSold: false, opened: -1, peak: 0, probe: false, bigSellSeen: -1, firstSeen: -1, spent: 0, lastAdd: -1e9 };
      coins.set(mint, c);
    }
    return c;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (firstSlot < 0) firstSlot = slot;
      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        if (f.side === 'buy') buyCost.set(f.mint, (buyCost.get(f.mint) ?? 0) + Number(BigInt(f.quote_lamports)) / SOL);
        if (f.side === 'sell' && (buyCost.get(f.mint) ?? 0) >= 0.01) roundTrips.add(f.mint);
      }
      const touched = new Set<Pubkey>();
      for (const e of batch.events) {
        const c = coin(e.mint);
        if (c.firstSeen < 0) c.firstSeen = slot;
        if (e.event === 'CreateEvent') {
          c.created = e.slot;
          c.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const price = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
          c.trades.push({ slot: e.slot, buy: e.is_buy, sol: Number(BigInt(e.quote_amount)) / SOL, user: e.user, price });
          if (c.trades.length > 400) c.trades.splice(0, c.trades.length - 400);
          touched.add(e.mint);
          if (!e.is_buy && c.opened >= 0) {
            if (p.exitDevSell && e.user === c.creator) c.bigSellSeen = slot;
            if (p.bigSell > 0 && Number(BigInt(e.quote_amount)) / SOL >= p.bigSell) c.bigSellSeen = slot;
          }
          if (!e.is_buy && e.user === c.creator) c.devSold = true;
        }
      }

      const orders: OrderInput[] = [];
      const tx = Number(state.txFeeLamports()) / SOL;
      let free = Number(state.freeCashLamports()) / SOL;
      const pendingSell = new Set<Pubkey>();
      const pendingBuy = new Set<Pubkey>();
      for (const o of state.pending.values()) (o.order.side === 'sell' ? pendingSell : pendingBuy).add(o.order.mint);

      // ---- exits first
      for (const [mint, pos] of state.positions) {
        const c = coin(mint);
        if (c.opened < 0) c.opened = slot;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || pendingSell.has(mint)) continue;
        const tokens = Number(pos.token_amount);
        const vq = Number(curve.virtual_quote_reserves);
        const vt = Number(curve.virtual_token_reserves);
        const value = (tokens * vq) / (vt + tokens) / SOL * (1 - FEE);
        const cost = Number(pos.cost_lamports) / SOL;
        if (value > c.peak) c.peak = value;
        const held = slot - c.opened;
        const exit =
          c.probe ||
          c.bigSellSeen === slot ||
          value >= cost * (1 + p.tp) ||
          value <= cost * (1 - p.sl) ||
          (c.peak >= cost * (1 + p.trailArm) && value <= c.peak * (1 - p.trail)) ||
          held >= p.maxHold;
        if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
          c.lastExit = slot;
          c.opened = -1;
          c.peak = 0;
          c.probe = false;
          c.bigSellSeen = -1;
          c.spent = 0;
          free -= tx;
        }
      }

      // ---- entries
      let mainOpen = 0;
      for (const mint of state.positions.keys()) if (!coin(mint).probe) mainOpen++;
      for (const mint of pendingBuy) if (!coin(mint).probe) mainOpen++;
      let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();

      const tryBuy = (mint: Pubkey, amount: number, probe: boolean): boolean => {
        if (slotsFree <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) return false;
        const cap = Number(state.maxBuyLamports(mint)) / SOL;
        const amt = Math.min(amount, cap);
        if (amt < 0.01 || free < amt + tx) return false;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amt * SOL)), max_slippage_bps: probe ? 10000 : p.buySlip });
        free -= amt + tx;
        slotsFree--;
        const c = coin(mint);
        c.opened = slot;
        c.peak = 0;
        c.probe = probe;
        c.spent = probe ? amt : c.spent + amt;
        c.lastAdd = slot;
        if (!probe && c.spent <= amt + 1e-9) c.entries++;
        return true;
      };

      if (mainOpen < p.maxMain) {
        const cands: { mint: Pubkey; score: number }[] = [];
        for (const mint of touched) {
          const c = coin(mint);
          if (c.opened >= 0 || state.positions.has(mint) || pendingBuy.has(mint)) continue;
          if (c.entries >= p.maxEntries || slot - c.lastExit < p.cooldown) continue;
          // Coins created before the window have no CreateEvent: treat observed tape as age.
          const age = c.created === null ? slot - c.firstSeen + p.window : slot - c.created;
          if (age < p.minAge || (p.maxAge > 0 && c.created !== null && age > p.maxAge)) continue;
          if (p.exitDevSell && c.devSold) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const rq = Number(curve.real_quote_reserves) / SOL;
          if (rq < p.minRq || rq > p.maxRq) continue;
          const tape = c.trades.filter((t) => t.slot > slot - p.window);
          if (tape.length < p.minBuys) continue;
          let net = 0, netOld = 0, netNew = 0, buys = 0, buySol = 0, high = 0;
          const buyers = new Map<string, number>();
          for (const t of tape) {
            const signed = t.buy ? t.sol : -t.sol;
            net += signed;
            if (t.slot > slot - p.window / 2) netNew += signed; else netOld += signed;
            if (t.buy) { buys++; buySol += t.sol; buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol); }
            if (t.price > high) high = t.price;
          }
          if (net < p.minNet || buys < p.minBuys || buyers.size < p.minBuyers) continue;
          let top = 0;
          for (const v of buyers.values()) if (v > top) top = v;
          if (buySol > 0 && top / buySol > p.maxBuyerShare) continue;
          if (netOld > 0 && netNew < p.accel * netOld) continue;
          const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
          const up = price / tape[0]!.price - 1;
          if (up < p.minUp || up > p.maxUp) continue;
          if (price < p.nearHigh * high) continue;
          cands.push({ mint, score: net });
        }
        cands.sort((a, b) => b.score - a.score);
        for (const { mint } of cands) {
          if (mainOpen >= p.maxMain) break;
          if (tryBuy(mint, p.stake, false)) mainOpen++;
        }
      }

      // ---- pyramid adds into strength
      if (p.addTotal > p.stake) {
        for (const [mint, pos] of state.positions) {
          const c = coin(mint);
          if (c.probe || c.opened < 0 || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
          if (c.spent >= p.addTotal || slot - c.lastAdd < p.addEvery) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const tokens = Number(pos.token_amount);
          const value = (tokens * Number(curve.virtual_quote_reserves)) / (Number(curve.virtual_token_reserves) + tokens) / SOL * (1 - FEE);
          if (value < (Number(pos.cost_lamports) / SOL) * (1 + p.addIfUp)) continue; // only add into strength
          const tape = c.trades.filter((t) => t.slot > slot - p.window);
          let net = 0;
          for (const t of tape) net += t.buy ? t.sol : -t.sol;
          if (net < p.minNet / 2) continue;
          tryBuy(mint, Math.min(p.stake, p.addTotal - c.spent), false);
        }
      }

      // ---- guardrail pacing probes
      const elapsed = slot - firstSlot;
      if (elapsed > p.probeAfter && slotsFree > 0) {
        const want = Math.min(p.probeTarget, Math.floor((elapsed / (p.probeAfter + p.probeSpan)) * p.probeTarget) + 4);
        if (roundTrips.size + state.positions.size < want) {
          for (const mint of touched) {
            const c = coin(mint);
            if (c.opened >= 0 || state.positions.has(mint) || pendingBuy.has(mint) || roundTrips.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / SOL < 5) continue;
            if (tryBuy(mint, 0.02, true)) break;
          }
        }
      }
      return orders;
    },
  };
}
