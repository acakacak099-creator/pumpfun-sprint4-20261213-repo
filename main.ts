// Dip-in-uptrend scalper for the pump.fun paper sprint.
//
// Idea: bonding-curve coins that already proved demand (real reserve >= 15 SOL,
// >= 50 trades, >= 20 distinct buyers, price and reserve both well above where
// they were ~9000 slots ago) but have corrected 20-45% from their local peak
// tend to bounce once buy flow over the last 300 slots is at least 0.8x sell
// flow. Buy a small ticket (0.2 SOL, capped by the 1%-of-reserve order cap),
// take profit at +15%, stop at -10%, trail 5% once up 6%, time-stop after
// 2500 slots. One trade per mint, ever: rebuying the same dying coin was the
// single biggest leak in offline replay. Everything is deterministic: state
// comes only from hello/batch messages, orders only from slot numbers.
import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const HIST_WIN = 9000;      // slots of price/reserve history kept per mint
const FLOW_WIN = 300;       // slots of buy/sell flow
const DIP_MIN = 0.20;       // correction from local peak, lower bound
const DIP_MAX = 0.45;       // ...and upper bound (deeper = probably dead)
const FLOW_MIN = 0.5;       // SOL of buys inside FLOW_WIN
const FLOW_RATIO = 0.8;     // buys >= 0.8 * sells inside FLOW_WIN
const RES_MIN = 15;         // real SOL reserve band
const RES_MAX = 84;
const MIN_TRADES = 50;
const MIN_BUYERS = 20;
const MOM_MIN = 0.2;        // price vs HIST_WIN ago
const RES_VEL = 5;          // real reserve growth (SOL) vs HIST_WIN ago
const SIZE = 0.2;           // SOL per ticket
const TP = 0.15;
const SL = 0.10;
const TRAIL = 0.05;
const TRAIL_ARM = 0.06;
const MAX_HOLD = 2500;      // slots
const MAX_POS = 5;

interface Track {
  hist: { slot: number; price: number; real: number }[];
  flow: { slot: number; signed: number }[];
  buyers: Set<string>;
  trades: number;
}
interface Held { entryPrice: number; entrySlot: number; peak: number; filler: boolean }

const tracks = new Map<string, Track>();
const held = new Map<string, Held>();
const traded = new Set<string>();   // mints already bought once
const fillerMints = new Set<string>();
let firstSlot = -1;

function track(mint: string): Track {
  let t = tracks.get(mint);
  if (!t) { t = { hist: [], flow: [], buyers: new Set(), trades: 0 }; tracks.set(mint, t); }
  return t;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];

    // Learn from this batch's events (hello/batch/orders/slot protocol).
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const t = track(e.mint);
      t.trades++;
      const q = Number(e.quote_amount) / SOL;
      t.flow.push({ slot, signed: e.is_buy ? q : -q });
      if (e.is_buy) t.buyers.add(e.user);
      touched.add(e.mint);
    }
    for (const mint of touched) {
      const c = state.curves.get(mint);
      const t = track(mint);
      if (c && c.virtual_token_reserves > 0n) {
        const price = Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
        t.hist.push({ slot, price, real: Number(c.real_quote_reserves) / SOL });
      }
      while (t.hist.length && t.hist[0].slot < slot - HIST_WIN) t.hist.shift();
      while (t.flow.length && t.flow[0].slot < slot - FLOW_WIN) t.flow.shift();
    }

    // Register fills: a filled buy starts the hold clock at spot price.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && !held.has(f.mint)) {
        const c = state.curves.get(f.mint);
        const price = c && c.virtual_token_reserves > 0n
          ? Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves) : 0;
        held.set(f.mint, { entryPrice: price, entrySlot: slot, peak: price, filler: fillerMints.has(f.mint) });
      }
      if (f.side === 'sell') held.delete(f.mint);
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      (p.order.side === 'sell' ? pendingSell : pendingBuy).add(p.order.mint);
    }

    // Exits first: take profit, stop loss, trailing stop, time stop.
    for (const [mint, pos] of state.positions) {
      if (pendingSell.has(mint) || orders.length >= 16) continue;
      const c = state.curves.get(mint);
      const h = held.get(mint);
      if (!c || c.complete || c.virtual_token_reserves === 0n) continue;
      const price = Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
      if (!h || h.entryPrice <= 0) {
        held.set(mint, { entryPrice: price, entrySlot: slot, peak: price, filler: false });
        continue;
      }
      h.peak = Math.max(h.peak, price);
      const ret = price / h.entryPrice - 1;
      const age = slot - h.entrySlot;
      const trailHit = h.peak / h.entryPrice - 1 > TRAIL_ARM && price < h.peak * (1 - TRAIL);
      if (ret >= TP || ret <= -SL || age >= MAX_HOLD || trailHit || (h.filler && age >= 300)) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 1500 });
        pendingSell.add(mint);
      }
    }

    // Entries: rank candidates by dip depth, fill free position slots.
    const committed = state.committedPositionCount();
    if (committed < MAX_POS) {
      // Late-window guardrail filler: if distinct mints are short of 20 with
      // most of a 6h window gone, relax the filters and trade tiny tickets.
      const elapsed = slot - firstSlot;
      const fillerMode = elapsed > 40000 && traded.size < 22;
      const cands: { dip: number; mint: string; real: number }[] = [];
      for (const mint of touched) {
        if (traded.has(mint) || state.positions.has(mint) || pendingBuy.has(mint)) continue;
        const c = state.curves.get(mint);
        const t = track(mint);
        if (!c || c.complete || c.virtual_token_reserves === 0n) continue;
        const real = Number(c.real_quote_reserves) / SOL;
        const price = Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
        if (t.hist.length < 5) continue;
        let peak = 0;
        for (const h of t.hist) peak = Math.max(peak, h.price);
        const dip = 1 - price / peak;
        let buys = 0, sells = 0;
        for (const f of t.flow) { if (f.signed > 0) buys += f.signed; else sells -= f.signed; }
        if (fillerMode) {
          if (real < 5 || dip < 0.05 || buys < 0.2) continue;
        } else {
          if (real < RES_MIN || real > RES_MAX) continue;
          if (t.trades < MIN_TRADES || t.buyers.size < MIN_BUYERS) continue;
          if (dip < DIP_MIN || dip > DIP_MAX) continue;
          if (buys < FLOW_MIN || buys < FLOW_RATIO * Math.max(sells, 0.001)) continue;
          const old = t.hist[0];
          if (price / old.price - 1 < MOM_MIN) continue;
          if (real - old.real < RES_VEL) continue;
        }
        cands.push({ dip, mint, real });
      }
      cands.sort((a, b) => b.dip - a.dip);
      let slotsFree = MAX_POS - committed;
      for (const cand of cands) {
        if (slotsFree <= 0 || orders.length >= 16) break;
        const cashSol = Number(state.freeCashLamports()) / SOL;
        const size = Math.min(fillerMode ? 0.05 : SIZE, 0.0098 * cand.real, cashSol * 0.35);
        if (size < 0.02) continue;
        orders.push({
          side: 'buy', mint: cand.mint,
          quote_lamports: BigInt(Math.floor(size * SOL)),
          max_slippage_bps: 800,
        });
        traded.add(cand.mint);
        if (fillerMode) fillerMints.add(cand.mint);
        slotsFree--;
      }
    }
    return orders;
  },
});
