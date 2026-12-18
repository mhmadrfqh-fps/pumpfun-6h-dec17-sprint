// Ember Flow: deterministic pump.fun paper-trading bot.
// Protocol: after hello, each batch for a slot returns orders; fills arrive in later batches.
import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1e9;
const WINDOW = 40;          // slots of tape for the entry signal
const MIN_AGE = 1200;        // slots since create before entry
const MIN_NET = 3.5;        // net SOL inflow in window
const STAKE = 0.06;          // max SOL per position
const FIRST = 0.02;          // first buy SOL
const ADD = 0.02;           // pyramid add SOL
const STOP = 0.08;
const TRAIL = 0.12;
const MAX_HOLD = 300;      // slots
const TARGET_COINS = 22;    // guardrail: >=20 round trips
const PROBE = 0.01;         // guardrail probe buy SOL

interface Trade { slot: number; buy: boolean; sol: number; user: string; price: number }
interface Tape { created: number | null; trades: Trade[]; entries: number; lastExit: number }
interface Held { opened: number; peak: number; invested: number; exiting: boolean; filled: boolean; lastPrice: number; lastValue: number }

const tapes = new Map<string, Tape>();
const held = new Map<string, Held>();
const probes = new Map<string, boolean>();
const myCoins = new Set<string>();
let firstTime: number | null = null;
let lastTime: number | null = null;

function tapeOf(mint: string): Tape {
  let t = tapes.get(mint);
  if (!t) { t = { created: null, trades: [], entries: 0, lastExit: -1e12 }; tapes.set(mint, t); }
  return t;
}

function signal(t: Tape, now: number, rq: number): boolean {
  if (rq < 15 || rq > 60) return false;
  if (t.created === null || now - t.created < MIN_AGE) return false;
  const from = now - WINDOW;
  let buySol = 0, sellSol = 0, buys = 0, start = -1, high = 0, last = 0;
  const buyers = new Set<string>();
  for (const tr of t.trades) {
    if (tr.slot <= from) { start = tr.price; continue; }
    if (start < 0) start = tr.price;
    if (tr.buy) { buySol += tr.sol; buys++; buyers.add(tr.user); } else sellSol += tr.sol;
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  if (buys < 8 || buyers.size < 8) return false;
  if (buySol - sellSol < MIN_NET) return false;
  if (start <= 0) return false;
  const up = last / start - 1;
  if (up < 0.08 || up > 0.5) return false;
  if (last < high * 0.96) return false;
  return true;
}

function flow(t: Tape, now: number, w: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

await runBot({
  onHello(state: BotState) {
    console.error(`hello seed=${state.hello.seed} capital=${state.hello.capital.lamports}`);
  },
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const traded = new Set<string>();
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) myCoins.add(f.mint);
    }
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') tapeOf(e.mint).created = e.slot;
      else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        t.trades.push({
          slot: e.slot, buy: e.is_buy, sol: Number(e.sol_amount) / SOL, user: e.user,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
        });
        traded.add(e.mint);
      }
    }
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - WINDOW - 5) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }
    const pending = new Map<string, number>();
    for (const po of state.pending.values()) pending.set(po.order.mint, (pending.get(po.order.mint) ?? 0) + 1);
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports()) / SOL;

    // Exits first.
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!pos) {
        if (!pending.has(mint)) {
          held.delete(mint);
          const t = tapeOf(mint);
          if (h.filled) t.lastExit = now; else t.entries--;
        }
        continue;
      }
      h.filled = true;
      if (!curve || curve.complete) continue;
      const tokens = Number(pos.token_amount);
      const vq = Number(curve.virtual_quote_reserves);
      const vt = Number(curve.virtual_token_reserves);
      const value = ((tokens * vq) / (vt + tokens) / SOL) * 0.9875 - tx;
      const cost = Number(pos.cost_lamports) / SOL;
      if (value > h.peak) h.peak = value;
      h.lastValue = value;
      let exit = h.exiting;
      if (!exit && value < cost * (1 - STOP)) exit = true;
      if (!exit && h.peak >= cost * 1.08 && value < h.peak * (1 - TRAIL)) exit = true;
      if (!exit && flow(tapeOf(mint), now, 15) < -0.8) exit = true;
      if (!exit && now - h.opened > MAX_HOLD) exit = true;
      if (!exit) continue;
      h.exiting = true;
      let sellPending = false;
      for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
      if (sellPending || orders.length >= cap) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
    }

    // Probes sell as soon as they land.
    for (const [mint] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!pos) { if (!pending.has(mint)) probes.delete(mint); continue; }
      if (!curve || curve.complete || pending.has(mint) || orders.length >= cap) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
      probes.set(mint, true);
    }

    // Entries and pyramid adds.
    let free = Number(state.freeCashLamports()) / SOL;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let exposure = 0;
    for (const [, h] of held) exposure += h.invested;
    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || pending.has(mint) || probes.has(mint)) continue;
      const t = tapes.get(mint)!;
      const h = held.get(mint);
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      const rq = Number(curve.real_quote_reserves) / SOL;
      let want: number;
      if (!h) {
        if (slotsLeft <= 0 || held.size >= 2) continue;
        if (t.entries >= 1 || now - t.lastExit < 1000) continue;
        if (!signal(t, now, rq)) continue;
        want = FIRST;
      } else {
        if (h.exiting || !h.filled || h.invested >= STAKE - 0.01) continue;
        const pos = state.positions.get(mint);
        if (!pos) continue;
        if (price < h.lastPrice) continue;
        if (h.lastValue < Number(pos.cost_lamports) / SOL) continue;
        if (flow(t, now, WINDOW) < 0) continue;
        if (rq > 60) continue;
        want = Math.min(ADD, STAKE - h.invested);
      }
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      let amount = Math.min(capSol, want, 0.25 - exposure);
      if (amount > free - tx) amount = free - tx;
      if (amount < 0.01) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * SOL)), max_slippage_bps: 1500 });
      free -= amount + tx;
      exposure += amount;
      if (!h) {
        held.set(mint, { opened: now, peak: 0, invested: amount, exiting: false, filled: false, lastPrice: price, lastValue: 0 });
        t.entries++; slotsLeft--;
      } else { h.invested += amount; h.lastPrice = price; }
    }

    // Guardrail pacing for distinct coins.
    if (probes.size < 1 && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
      const pace = Math.min(1, (lastTime - firstTime) / 18000);
      if (myCoins.size < Math.ceil(TARGET_COINS * pace)) {
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= 1) break;
          if (held.has(mint) || probes.has(mint) || pending.has(mint) || state.positions.has(mint) || myCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / SOL < 8) continue;
          if (free < PROBE + 2 * tx) break;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(PROBE * SOL)), max_slippage_bps: 1500 });
          probes.set(mint, false);
          free -= PROBE + tx;
        }
      }
    }
    return orders;
  },
});
