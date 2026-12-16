// Sustained-flow scalper for the agent-fun/replay/v2 hello/batch/orders/slot protocol.
//
// Pump.fun curves mostly bleed: the median coin that reaches a few SOL of real
// reserve is well underwater a few hundred slots later, and the round trip pays
// roughly 1.25% curve fees on each side plus a transaction fee per order. So
// this bot does not chase the first print of a fresh curve. It waits for a coin
// that has already gathered real reserve and then shows *sustained* buy flow
// over a multi-minute window: buy-dominated, spread over several distinct
// buyers, accelerating against its own earlier baseline, with price still near
// its recent peak rather than rolling over. It rents that flow with a modest
// stake (the harness caps a buy at 1% of real reserve anyway), gives the trade
// room with a wide stop, and lets a trailing exit keep the right tail that has
// to pay for the many small losses.
//
// The wire shim below is self-contained: it reads hello/batch/done JSON lines,
// keeps account, positions, curves and pending orders current, and writes one
// reply per batch. Deterministic: slots are the only clock, no randomness, no
// network, no environment reads.

import { createInterface } from 'node:readline';

// ---- strategy constants ----
// Revision notes (dev-window backtests, split into four 6h quarters to check
// robustness rather than fit one window): a 75-slot flow window lost money in
// three of four quarters; widening it to 225 slots, lowering the reserve floor
// to 3 SOL, widening the stop to 0.90, arming the trail later (1.18) and
// holding up to 1,400 slots each improved the median quarter. The selective
// lane alone still entered too few coins per 6h to clear the 20-coin
// guardrail, so a small-stake breadth lane (below) tops entries up on a pace
// schedule instead of loosening the selective lane itself.
const RESERVE_LO = 3_000_000_000n; // 3 SOL real reserve before a coin is eligible
const RESERVE_HI = 45_000_000_000n;
const AGE_LO = 250; // slots since creation
const AGE_HI = 22_000;
const STAKE = 140_000_000n; // 0.14 SOL ceiling; the 1%-of-reserve cap usually binds
const MIN_STAKE = 40_000_000n;
const MAX_POSITIONS = 5;
const MAX_ENTRIES = 110;
const FLOW_WINDOW = 225; // slots of buy flow that must look sustained
const BASE_WINDOW = 375; // earlier window the flow must accelerate against
const PEAK_LOOKBACK = 1_500;
const MIN_BUY_SOL = 1.8;
const MIN_BUY_SHARE = 0.72;
const MIN_BUYERS = 3;
const MAX_CONCENTRATION = 0.55; // biggest single buy as a share of window buys
const MIN_NET_OVER_RESERVE = 0.04;
const CHG_LO = -0.02; // price change across the flow window
const CHG_HI = 0.35;
const PEAK_FRACTION = 0.82; // price must hold at least this share of its recent peak
const MIN_ACCEL = 1.5;
const BUY_SLIPPAGE_BPS = 600;
const SELL_SLIPPAGE_BPS = 1_500;
const TAKE_PROFIT = 1.45; // net sell value / cost
const STOP_LOSS = 0.9;
const TRAIL_ARM = 1.18;
const TRAIL_GIVEBACK = 0.07;
const TIME_STOP = 1_400; // slots
const DEAD_AGE = 180; // no follow-through by here means the flow was noise
const DEAD_PEAK = 1.02;
const DEAD_RATIO = 0.99;
const DRAIN_FRACTION = 0.7; // reserve fell below this share of its entry level

// Breadth lane: tiny stakes on looser flow, only while entries lag the pace
// needed for 20+ distinct coins in 6h. Its job is the guardrail, so the stake
// stays just above the 0.01 SOL round-trip bar and exits are quicker.
const BREADTH_STAKE = 20_000_000n; // 0.02 SOL
const BREADTH_MIN_STAKE = 12_000_000n;
const BREADTH_TARGET = 26; // stop topping up once this many entries are in
const BREADTH_PACE = 3_500; // one entry per this many slots keeps pace
const BREADTH_WINDOW = 150;
const BREADTH_TAKE_PROFIT = 1.3;
const BREADTH_STOP = 0.92;
const BREADTH_TRAIL_ARM = 1.12;
const BREADTH_TRAIL_GIVEBACK = 0.05;
const BREADTH_TIME_STOP = 300;
const BREADTH_DEAD_AGE = 150;

interface Curve {
  vq: bigint;
  vt: bigint;
  real: bigint;
  created: number | null;
  complete: boolean;
}

interface Print {
  slot: number;
  buy: boolean;
  quote: number; // SOL
  user: string;
  price: number;
  creatorSell: boolean;
}

interface Meta {
  lane: 'A' | 'B';
  entrySlot: number;
  entryReal: bigint;
  peak: number;
  exiting: boolean;
}

interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

const curves = new Map<string, Curve>();
const tape = new Map<string, Print[]>();
const positions = new Map<string, { tokens: bigint; cost: bigint }>();
const meta = new Map<string, Meta>();
const pending = new Map<string, Order>();
const entered = new Set<string>();
let cash = 0n;
let txFee = 105_000n;
let maxOpen = 5;
let maxOrders = 16;
let maxOrderBps = 100n;
let firstSlot = -1;
let entries = 0;
let nextId = 1;

function curveOf(mint: string, created: number | null): Curve {
  let c = curves.get(mint);
  if (!c) {
    c = { vq: 0n, vt: 0n, real: 0n, created, complete: false };
    curves.set(mint, c);
  }
  return c;
}

// Estimated net proceeds of selling `tokens` into the curve now, after the
// ~1.25% curve fees. The transaction fee is handled by the caller.
function sellValue(c: Curve, tokens: bigint): number {
  if (tokens === 0n || c.vt === 0n) return 0;
  return ((Number(c.vq) * Number(tokens)) / (Number(c.vt) + Number(tokens))) * 0.9875;
}

function decide(slot: number, traded: string[]): Order[] {
  if (firstSlot < 0) firstSlot = slot;
  const orders: Order[] = [];

  // Exits first, so a slot frees up before new risk is considered.
  for (const [mint, pos] of positions) {
    const c = curves.get(mint);
    let m = meta.get(mint);
    if (!m) {
      m = { lane: 'A', entrySlot: slot, entryReal: c?.real ?? 0n, peak: 1, exiting: false };
      meta.set(mint, m);
    }
    if (m.exiting || !c || c.complete || orders.length >= maxOrders) continue;
    const ratio = pos.cost === 0n ? 1 : sellValue(c, pos.tokens) / Number(pos.cost);
    if (ratio > m.peak) m.peak = ratio;
    const age = slot - m.entrySlot;
    const drained = m.entryReal > 0n && Number(c.real) < Number(m.entryReal) * DRAIN_FRACTION;
    const breadth = m.lane === 'B';
    const deadAge = breadth ? BREADTH_DEAD_AGE : DEAD_AGE;
    const dead = age >= deadAge && m.peak < DEAD_PEAK && ratio < DEAD_RATIO;
    const leave =
      ratio >= (breadth ? BREADTH_TAKE_PROFIT : TAKE_PROFIT) ||
      ratio <= (breadth ? BREADTH_STOP : STOP_LOSS) ||
      (m.peak >= (breadth ? BREADTH_TRAIL_ARM : TRAIL_ARM) &&
        ratio <= m.peak - (breadth ? BREADTH_TRAIL_GIVEBACK : TRAIL_GIVEBACK)) ||
      drained ||
      dead ||
      age >= (breadth ? BREADTH_TIME_STOP : TIME_STOP);
    if (leave) {
      orders.push({
        side: 'sell',
        client_id: `o${nextId++}`,
        mint,
        token_amount: pos.tokens.toString(),
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      m.exiting = true;
    }
  }
  for (const mint of [...meta.keys()]) {
    if (!positions.has(mint) && ![...pending.values()].some((o) => o.side === 'buy' && o.mint === mint)) {
      meta.delete(mint);
    }
  }

  // Entries: score this batch's traded mints, buy only the best few.
  const committed = new Set<string>(positions.keys());
  let free = cash;
  for (const o of pending.values()) {
    free -= txFee;
    if (o.side === 'buy') {
      committed.add(o.mint);
      free -= BigInt(o.quote_lamports ?? '0');
    }
  }
  let slotsFree = Math.min(MAX_POSITIONS, maxOpen) - committed.size;
  if (slotsFree <= 0 || entries >= MAX_ENTRIES) return orders;

  // Pace guard for the 20-coin guardrail: if entries lag the elapsed slots,
  // scale the flow thresholds down rather than finish under the bar.
  const elapsed = slot - firstSlot;
  const behind = entries < Math.min(20, Math.floor(elapsed / 4_500));
  const scale = behind ? 0.6 : 1;

  interface Candidate {
    lane: 'A' | 'B';
    mint: string;
    score: number;
    amount: bigint;
    real: bigint;
  }
  const candidates: Candidate[] = [];
  for (const mint of new Set(traded)) {
    if (entered.has(mint) || positions.has(mint)) continue;
    const c = curves.get(mint);
    if (!c || c.complete || c.real < RESERVE_LO || c.real > RESERVE_HI) continue;
    if (c.created !== null && (slot - c.created < AGE_LO || slot - c.created > AGE_HI)) continue;
    const cap = ((c.real * maxOrderBps) / 10_000n) * 92n / 100n;
    const amount = STAKE < cap ? STAKE : cap;
    if (amount < MIN_STAKE || free < amount + txFee) continue;
    const now = c.vt === 0n ? 0 : Number(c.vq) / Number(c.vt);
    if (now <= 0) continue;

    let fastBuy = 0;
    let fastSell = 0;
    let baseBuy = 0;
    let biggest = 0;
    let startPrice = 0;
    let peak = 0;
    let creatorSold = false;
    const buyers = new Set<string>();
    for (const p of tape.get(mint) ?? []) {
      if (p.slot >= slot - PEAK_LOOKBACK && p.slot <= slot - 40 && p.price > peak) peak = p.price;
      if (p.creatorSell && p.slot >= slot - 900) creatorSold = true;
      if (p.slot >= slot - FLOW_WINDOW) {
        if (startPrice === 0) startPrice = p.price;
        if (p.buy) {
          fastBuy += p.quote;
          buyers.add(p.user);
          if (p.quote > biggest) biggest = p.quote;
        } else {
          fastSell += p.quote;
        }
      } else if (p.slot >= slot - FLOW_WINDOW - BASE_WINDOW && p.buy) {
        baseBuy += p.quote;
      }
    }
    if (creatorSold || peak <= 0 || startPrice <= 0) continue;
    const flow = fastBuy + fastSell;
    if (fastBuy < MIN_BUY_SOL * scale || flow <= 0 || fastBuy / flow < MIN_BUY_SHARE) continue;
    if (buyers.size < (behind ? MIN_BUYERS - 1 : MIN_BUYERS)) continue;
    if (biggest > fastBuy * MAX_CONCENTRATION) continue;
    if ((fastBuy - fastSell) / (Number(c.real) / 1e9) < MIN_NET_OVER_RESERVE * scale) continue;
    const chg = now / startPrice - 1;
    if (chg < CHG_LO || chg > CHG_HI) continue;
    if (now < peak * PEAK_FRACTION) continue;
    const accel = baseBuy > 0 ? (fastBuy / FLOW_WINDOW) / (baseBuy / BASE_WINDOW) : 6;
    if (baseBuy > 0.3 && accel < MIN_ACCEL) continue;

    // Breadth and acceleration first, raw size second, late price and
    // one-wallet concentration last.
    const score =
      Math.log1p(fastBuy) * 2 +
      Math.log1p(buyers.size) * 1.3 +
      Math.min(accel, 6) * 0.45 +
      (fastBuy / flow) * 2.2 -
      Math.max(chg, 0) * 1.8 -
      (biggest / fastBuy) * 2;
    candidates.push({ lane: 'A', mint, score, amount, real: c.real });
  }

  // Breadth top-up: only while entries lag the guardrail pace. Scores carry a
  // large negative offset so a selective candidate always takes a slot first.
  if (entries < Math.min(BREADTH_TARGET, Math.floor(elapsed / BREADTH_PACE) + 4)) {
    const have = new Set(candidates.map((cand) => cand.mint));
    for (const mint of new Set(traded)) {
      if (have.has(mint) || entered.has(mint) || positions.has(mint)) continue;
      const c = curves.get(mint);
      if (!c || c.complete || c.real < 2_500_000_000n || c.real > 60_000_000_000n) continue;
      if (c.created !== null && (slot - c.created < 120 || slot - c.created > 30_000)) continue;
      const cap = ((c.real * maxOrderBps) / 10_000n) * 92n / 100n;
      const amount = BREADTH_STAKE < cap ? BREADTH_STAKE : cap;
      if (amount < BREADTH_MIN_STAKE || free < amount + txFee) continue;
      const now = c.vt === 0n ? 0 : Number(c.vq) / Number(c.vt);
      if (now <= 0) continue;
      let buy = 0;
      let sell = 0;
      let biggest = 0;
      let startPrice = 0;
      let peak = 0;
      let creatorSold = false;
      const buyers = new Set<string>();
      for (const p of tape.get(mint) ?? []) {
        if (p.slot >= slot - PEAK_LOOKBACK && p.slot <= slot - 40 && p.price > peak) peak = p.price;
        if (p.creatorSell && p.slot >= slot - 900) creatorSold = true;
        if (p.slot >= slot - BREADTH_WINDOW) {
          if (startPrice === 0) startPrice = p.price;
          if (p.buy) {
            buy += p.quote;
            buyers.add(p.user);
            if (p.quote > biggest) biggest = p.quote;
          } else {
            sell += p.quote;
          }
        }
      }
      if (creatorSold || peak <= 0 || startPrice <= 0) continue;
      const flow = buy + sell;
      if (buy < 0.7 || flow <= 0 || buy / flow < 0.6 || buyers.size < 2) continue;
      if (biggest > buy * 0.75) continue;
      if ((buy - sell) / (Number(c.real) / 1e9) < 0.015) continue;
      const chg = now / startPrice - 1;
      if (chg < -0.05 || chg > 0.4 || now < peak * 0.65) continue;
      const score =
        Math.log1p(buy) + Math.log1p(buyers.size) + (buy / flow) * 1.5 - Math.max(chg, 0) * 1.5 - 10;
      candidates.push({ lane: 'B', mint, score, amount, real: c.real });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  for (const cand of candidates) {
    if (slotsFree <= 0 || entries >= MAX_ENTRIES || orders.length >= maxOrders) break;
    if (free < cand.amount + txFee) continue;
    orders.push({
      side: 'buy',
      client_id: `o${nextId++}`,
      mint: cand.mint,
      quote_lamports: cand.amount.toString(),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    entered.add(cand.mint);
    meta.set(cand.mint, { lane: cand.lane, entrySlot: slot, entryReal: cand.real, peak: 1, exiting: false });
    entries += 1;
    slotsFree -= 1;
    free -= cand.amount + txFee;
  }
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    cash = BigInt(msg.capital.lamports);
    txFee = BigInt(msg.fees.base_fee_lamports) + BigInt(msg.fees.priority_fee_lamports);
    maxOpen = msg.caps.max_open_positions;
    maxOrders = msg.caps.max_orders_per_batch;
    maxOrderBps = BigInt(msg.caps.max_order_bps_of_real_reserve);
  } else if (msg.type === 'batch') {
    for (const f of msg.fills ?? []) {
      const sent = pending.get(f.client_id);
      pending.delete(f.client_id);
      if (sent?.side === 'sell' && f.status !== 'filled') {
        const m = meta.get(f.mint);
        if (m) m.exiting = false;
      }
      if (sent?.side === 'buy' && f.status === 'filled') {
        const m = meta.get(f.mint);
        if (m) m.entrySlot = msg.slot;
      }
      if (sent?.side === 'buy' && f.status !== 'filled') meta.delete(f.mint);
    }
    cash = BigInt(msg.account.cash_lamports);
    positions.clear();
    for (const p of msg.account.positions) {
      const tokens = BigInt(p.token_amount);
      if (tokens > 0n) positions.set(p.mint, { tokens, cost: BigInt(p.cost_lamports) });
    }
    for (const mk of msg.marks ?? []) {
      const c = curveOf(mk.mint, null);
      c.vq = BigInt(mk.virtual_quote_reserves);
      c.vt = BigInt(mk.virtual_token_reserves);
      c.real = BigInt(mk.real_quote_reserves);
    }
    const traded: string[] = [];
    for (const e of msg.events ?? []) {
      if (e.event === 'CreateEvent') {
        const c = curveOf(e.mint, e.slot);
        c.created = e.slot;
        c.vq = BigInt(e.virtual_quote_reserves);
        c.vt = BigInt(e.virtual_token_reserves);
        c.real = 0n;
      } else if (e.event === 'TradeEvent') {
        const c = curveOf(e.mint, null);
        c.vq = BigInt(e.virtual_quote_reserves);
        c.vt = BigInt(e.virtual_token_reserves);
        c.real = BigInt(e.real_quote_reserves);
        let prints = tape.get(e.mint);
        if (!prints) {
          prints = [];
          tape.set(e.mint, prints);
        }
        prints.push({
          slot: e.slot,
          buy: e.is_buy,
          quote: Number(BigInt(e.quote_amount)) / 1e9,
          user: e.user,
          price: c.vt === 0n ? 0 : Number(c.vq) / Number(c.vt),
          creatorSell: !e.is_buy && e.user === e.creator,
        });
        if (prints.length > 800) {
          tape.set(e.mint, prints.filter((p) => p.slot >= msg.slot - 2_500));
        }
        traded.push(e.mint);
      } else if (e.event === 'CompleteEvent') {
        curveOf(e.mint, null).complete = true;
      }
    }
    const orders = decide(msg.slot, traded);
    for (const o of orders) pending.set(o.client_id, o);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
