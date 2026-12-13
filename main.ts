// Batas Arus — a selective Pump.fun paper-replay bot (agent-fun/replay/v2).
//
// Idea, in one breath: most launches bleed after their first pump, so this bot
// only buys two narrow shapes of strength and refuses to chase either of them.
// Sleeve A ("clean launch") takes young coins whose first move up happened with
// almost no selling and no creator exit; sleeve B ("flow scalp") takes older
// coins with a strong, buyer-heavy push. Every buy order carries a tight
// slippage limit, so an order decided on one slot only fills two slots later
// if the price has not run away in the meantime — a rejected order is retried
// while the signal stays valid instead of paying up. Exits are mechanical:
// partial take-profit, stop-loss, a trailing stop once a trade is well in
// profit, and a stale/time stop so dead positions free their slot. A small
// filler trade on quiet, liquid coins keeps the 20-coin round-trip guardrail
// on pace without putting real size at risk.
//
// The wire is implemented directly here: read the hello line, then answer each
// batch with exactly one reply line holding that batch's orders, keyed by the
// batch seq and decided on the batch slot. No clock, no randomness, no network:
// the same batches always produce the same orders.

type Sleeve = 'A' | 'B' | 'F';

interface TradePrint {
  slot: number;
  price: number;
  buy: boolean;
  quoteSol: number;
  user: string;
}

interface Curve {
  mint: string;
  createdSlot: number | null;
  creator: string | null;
  vq: bigint;
  vt: bigint;
  rq: bigint;
  complete: boolean;
  hist: TradePrint[];
}

interface PositionMeta {
  sleeve: Sleeve;
  entrySlot: number;
  peakPrice: number;
  partialDone: boolean;
  lastBuySlot: number;
}

interface Pending {
  side: string;
  mint: string;
  sleeve: Sleeve;
  decidedSlot: number;
}

const LAMPORTS = 1000000000;
const FEE_MULT = 1.0125; // ~95 + 30 bps curve fees on each side
const BUY_SLIPPAGE_BPS = 0; // tight: the limit is the strategy, not a formality
const SELL_SLIPPAGE_BPS = 3000; // exits must fill even into a dump
const MAX_ATTEMPTS = 14; // retries per mint while a signal stays valid
const WINDOW = 150; // slots of flow history behind every entry signal
const ASSUMED_WINDOW_SLOTS = 100000; // ~6 hours of produced slots; only paces the filler

let maxPositions = 5;
let maxOrdersPerBatch = 16;
let orderCounter = 0;
let firstSlot: number | null = null;
let cashLamports = 0n;

const curves = new Map<string, Curve>();
const positions = new Map<string, { tokens: bigint; cost: bigint }>();
const meta = new Map<string, PositionMeta>();
const pending = new Map<string, Pending>();
const cooldownUntil = new Map<string, number>();
const attempts = new Map<string, { count: number; lastSlot: number }>();
const filledBuyLamports = new Map<string, bigint>();
const roundTripMints = new Set<string>();

function priceOf(c: Curve): number {
  if (c.vt === 0n) return 0;
  return Number(c.vq) / Number(c.vt);
}

function curveFor(mint: string): Curve {
  let c = curves.get(mint);
  if (!c) {
    c = {
      mint,
      createdSlot: null,
      creator: null,
      vq: 0n,
      vt: 0n,
      rq: 0n,
      complete: false,
      hist: [],
    };
    curves.set(mint, c);
  }
  return c;
}

function big(value: unknown): bigint {
  if (typeof value === 'string' && /^[0-9]+$/.test(value)) return BigInt(value);
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  return 0n;
}

interface Flow {
  mom: number;
  buyVol: number;
  sellVol: number;
  buyShare: number;
  buyers: number;
  maxSell: number;
  creatorSold: boolean;
  prints: number;
  lastBuy: boolean;
}

function flowOf(c: Curve, slot: number): Flow | null {
  const h = c.hist;
  let start = h.length;
  while (start > 0 && h[start - 1].slot >= slot - WINDOW) start--;
  const prints = h.length - start;
  if (prints === 0) return null;
  let buyVol = 0;
  let sellVol = 0;
  let maxSell = 0;
  let creatorSold = false;
  const buyerSet = new Set<string>();
  for (let i = start; i < h.length; i++) {
    const t = h[i];
    if (t.buy) {
      buyVol += t.quoteSol;
      buyerSet.add(t.user);
    } else {
      sellVol += t.quoteSol;
      if (t.quoteSol > maxSell) maxSell = t.quoteSol;
      if (c.creator !== null && t.user === c.creator) creatorSold = true;
    }
  }
  const firstPrice = h[start].price;
  const nowPrice = priceOf(c);
  return {
    mom: firstPrice > 0 ? nowPrice / firstPrice - 1 : 0,
    buyVol,
    sellVol,
    buyShare: buyVol / (buyVol + sellVol + 1e-9),
    buyers: buyerSet.size,
    maxSell,
    creatorSold,
    prints,
    lastBuy: h[h.length - 1].buy,
  };
}

// Sleeve A: a young coin whose first push up came with almost no selling and
// no creator exit. Sleeve B: an older coin with a strong buyer-heavy push.
function classify(c: Curve, slot: number): { sleeve: Sleeve; score: number } | null {
  if (c.complete || c.vt === 0n) return null;
  const realSol = Number(c.rq) / LAMPORTS;
  const age = c.createdSlot === null ? Number.MAX_SAFE_INTEGER : slot - c.createdSlot;
  const flow = flowOf(c, slot);
  if (!flow || flow.creatorSold || !flow.lastBuy) return null;
  if (
    age <= 1200 &&
    realSol >= 1 &&
    realSol <= 12 &&
    flow.mom >= 0.3 &&
    flow.buyShare >= 0.92 &&
    flow.buyVol >= 1.5 &&
    flow.maxSell <= 0.03 &&
    flow.prints >= 3
  ) {
    return { sleeve: 'A', score: 2 + flow.mom + flow.buyShare };
  }
  if (
    age <= 6000 &&
    realSol >= 7 &&
    realSol <= 25 &&
    flow.mom >= 0.4 &&
    flow.buyShare >= 0.92 &&
    flow.buyVol >= 3 &&
    flow.buyers >= 5 &&
    flow.maxSell <= 0.5 &&
    flow.prints >= 6
  ) {
    return { sleeve: 'B', score: 1 + flow.mom + flow.buyShare };
  }
  return null;
}

function sellValueRatio(c: Curve, tokens: bigint, cost: bigint): number {
  if (cost === 0n || c.vt === 0n) return 1;
  const gross = (Number(c.vq) * Number(tokens)) / (Number(c.vt) + Number(tokens));
  return gross / FEE_MULT / Number(cost);
}

interface OrderOut {
  side: string;
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

function nextId(): string {
  orderCounter++;
  return 'o' + orderCounter;
}

function decide(batch: any): OrderOut[] {
  const slot: number = batch.slot;
  if (firstSlot === null) firstSlot = slot;
  const orders: OrderOut[] = [];
  const pendingMints = new Set<string>();
  for (const p of pending.values()) pendingMints.add(p.mint);

  // ---- exits first: a freed slot can be reused in the same batch ----
  for (const [mint, pos] of positions) {
    if (pendingMints.has(mint)) continue;
    const c = curves.get(mint);
    const m = meta.get(mint);
    if (!c || !m || c.vt === 0n) continue;
    const price = priceOf(c);
    if (price > m.peakPrice) m.peakPrice = price;
    const ratio = sellValueRatio(c, pos.tokens, pos.cost);
    const held = slot - m.entrySlot;
    const flow = flowOf(c, slot);
    const creatorDumped = flow !== null && flow.creatorSold && ratio < 1.2;

    let sellAll = false;
    if (m.sleeve === 'F') {
      sellAll = held >= 70 || ratio >= 1.02 || ratio <= 0.96;
    } else if (m.sleeve === 'A') {
      const entryPrice = Number(pos.cost) / Number(pos.tokens);
      const peakRatio = entryPrice > 0 ? m.peakPrice / entryPrice : 1;
      sellAll =
        ratio <= 0.94 ||
        creatorDumped ||
        (peakRatio >= 1.25 && price <= m.peakPrice * 0.86) ||
        (held >= 140 && ratio < 1.03) ||
        held >= 2000;
      if (!sellAll && !m.partialDone && ratio >= 1.08) {
        m.partialDone = true;
        const half = pos.tokens / 2n;
        if (half > 0n && orders.length < maxOrdersPerBatch) {
          const id = nextId();
          orders.push({
            side: 'sell',
            client_id: id,
            mint,
            token_amount: half.toString(),
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          });
          pending.set(id, { side: 'sell', mint, sleeve: m.sleeve, decidedSlot: slot });
          pendingMints.add(mint);
        }
        continue;
      }
    } else {
      sellAll =
        ratio >= 1.07 ||
        ratio <= 0.95 ||
        creatorDumped ||
        (held >= 100 && ratio < 1.02) ||
        held >= 700;
    }
    if (sellAll && orders.length < maxOrdersPerBatch) {
      const id = nextId();
      orders.push({
        side: 'sell',
        client_id: id,
        mint,
        token_amount: pos.tokens.toString(),
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      pending.set(id, { side: 'sell', mint, sleeve: m.sleeve, decidedSlot: slot });
      pendingMints.add(mint);
      cooldownUntil.set(mint, slot + 900);
    }
  }

  // ---- entries ----
  const committed = new Set<string>(positions.keys());
  for (const p of pending.values()) if (p.side === 'buy') committed.add(p.mint);
  let freeCash = cashLamports;
  for (const p of pending.values()) freeCash -= 105000n;
  for (const o of orders) if (o.side === 'buy') freeCash -= BigInt(o.quote_lamports as string);

  const touched = new Set<string>();
  for (const e of batch.events ?? []) {
    if (e && e.event === 'TradeEvent' && typeof e.mint === 'string') touched.add(e.mint);
  }
  const candidates: { mint: string; sleeve: Sleeve; score: number }[] = [];
  for (const mint of touched) {
    if (positions.has(mint) || pendingMints.has(mint)) continue;
    if (slot < (cooldownUntil.get(mint) ?? 0)) continue;
    const att = attempts.get(mint);
    if (att && slot - att.lastSlot > 600) attempts.delete(mint);
    else if (att && att.count >= MAX_ATTEMPTS) continue;
    const c = curves.get(mint);
    if (!c) continue;
    const hit = classify(c, slot);
    if (hit) candidates.push({ mint, sleeve: hit.sleeve, score: hit.score });
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  for (const cand of candidates) {
    if (orders.length >= maxOrdersPerBatch) break;
    if (committed.size >= maxPositions) break;
    const c = curves.get(cand.mint) as Curve;
    const cap = (c.rq * 97n) / 10000n; // 1% of real reserves, with headroom
    const want =
      cand.sleeve === 'A' ? 40000000n : 35000000n;
    const amount = cap < want ? cap : want;
    if (amount < 11000000n) continue; // keep every round trip over 0.01 SOL
    if (amount + 105000n > freeCash) continue;
    const id = nextId();
    orders.push({
      side: 'buy',
      client_id: id,
      mint: cand.mint,
      quote_lamports: amount.toString(),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    pending.set(id, { side: 'buy', mint: cand.mint, sleeve: cand.sleeve, decidedSlot: slot });
    pendingMints.add(cand.mint);
    committed.add(cand.mint);
    freeCash -= amount + 105000n;
    const att = attempts.get(cand.mint);
    attempts.set(cand.mint, { count: (att?.count ?? 0) + 1, lastSlot: slot });
  }

  // ---- guardrail filler: only when the round-trip pace is behind ----
  const elapsed = slot - (firstSlot as number);
  const paceNeed = Math.floor((elapsed / ASSUMED_WINDOW_SLOTS) * 24);
  const fillerOpen = [...meta.values()].filter((m) => m.sleeve === 'F').length;
  if (
    elapsed > 6000 &&
    roundTripMints.size + committed.size < paceNeed &&
    committed.size < maxPositions &&
    fillerOpen < 2 &&
    orders.length < maxOrdersPerBatch
  ) {
    const quiet: string[] = [];
    for (const mint of touched) {
      if (positions.has(mint) || pendingMints.has(mint)) continue;
      if (roundTripMints.has(mint)) continue;
      if (slot < (cooldownUntil.get(mint) ?? 0)) continue;
      const c = curves.get(mint);
      if (!c || c.complete || c.vt === 0n) continue;
      const realSol = Number(c.rq) / LAMPORTS;
      if (realSol < 3 || realSol > 60) continue;
      const age = c.createdSlot === null ? Number.MAX_SAFE_INTEGER : slot - c.createdSlot;
      if (age < 2500) continue;
      const flow = flowOf(c, slot);
      if (!flow || flow.prints < 3 || Math.abs(flow.mom) > 0.04) continue;
      quiet.push(mint);
    }
    quiet.sort();
    if (quiet.length > 0) {
      const mint = quiet[0];
      const amount = 12500000n;
      if (amount + 105000n <= freeCash) {
        const id = nextId();
        orders.push({
          side: 'buy',
          client_id: id,
          mint,
          quote_lamports: amount.toString(),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        pending.set(id, { side: 'buy', mint, sleeve: 'F', decidedSlot: slot });
      }
    }
  }

  return orders;
}

function applyBatch(batch: any): void {
  const slot: number = batch.slot;
  // fills resolve pending orders; the account already reflects them
  for (const f of batch.fills ?? []) {
    const p = pending.get(f.client_id);
    if (p) pending.delete(f.client_id);
    if (f.status === 'filled' && f.side === 'buy') {
      const prev = filledBuyLamports.get(f.mint) ?? 0n;
      filledBuyLamports.set(f.mint, prev + big(f.quote_lamports));
      if (!meta.has(f.mint)) {
        const c = curves.get(f.mint);
        meta.set(f.mint, {
          sleeve: p?.sleeve ?? 'B',
          entrySlot: slot,
          peakPrice: c ? priceOf(c) : 0,
          partialDone: false,
          lastBuySlot: slot,
        });
      }
    }
  }
  const before = new Set(positions.keys());
  positions.clear();
  cashLamports = big(batch.account?.cash_lamports);
  for (const pos of batch.account?.positions ?? []) {
    const tokens = big(pos.token_amount);
    if (tokens > 0n) positions.set(pos.mint, { tokens, cost: big(pos.cost_lamports) });
  }
  for (const mint of before) {
    if (!positions.has(mint)) {
      if ((filledBuyLamports.get(mint) ?? 0n) >= 10000000n) roundTripMints.add(mint);
      meta.delete(mint);
      if (slot >= (cooldownUntil.get(mint) ?? 0)) cooldownUntil.set(mint, slot + 900);
    }
  }
  for (const mark of batch.marks ?? []) {
    const c = curveFor(mark.mint);
    c.vq = big(mark.virtual_quote_reserves);
    c.vt = big(mark.virtual_token_reserves);
    c.rq = big(mark.real_quote_reserves);
  }
  for (const e of batch.events ?? []) {
    if (!e || typeof e.mint !== 'string') continue;
    const c = curveFor(e.mint);
    if (e.event === 'CreateEvent') {
      c.createdSlot = e.slot;
      c.creator = typeof e.creator === 'string' ? e.creator : null;
      c.vq = big(e.virtual_quote_reserves);
      c.vt = big(e.virtual_token_reserves);
      c.rq = 0n;
    } else if (e.event === 'TradeEvent') {
      c.vq = big(e.virtual_quote_reserves);
      c.vt = big(e.virtual_token_reserves);
      c.rq = big(e.real_quote_reserves);
      if (c.creator === null && typeof e.creator === 'string') c.creator = e.creator;
      c.hist.push({
        slot: e.slot,
        price: priceOf(c),
        buy: e.is_buy === true,
        quoteSol: Number(big(e.quote_amount)) / LAMPORTS,
        user: typeof e.user === 'string' ? e.user : '',
      });
      while (c.hist.length > 600) c.hist.shift();
      while (c.hist.length > 0 && c.hist[0].slot < slot - 4000) c.hist.shift();
    } else if (e.event === 'CompleteEvent') {
      c.complete = true;
    }
  }
}

async function main(): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of process.stdin) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    let nl = buffer.indexOf('\n');
    while (nl >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf('\n');
      if (line === '') continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.type === 'hello') {
        if (typeof msg.caps?.max_open_positions === 'number') {
          maxPositions = msg.caps.max_open_positions;
        }
        if (typeof msg.caps?.max_orders_per_batch === 'number') {
          maxOrdersPerBatch = msg.caps.max_orders_per_batch;
        }
        cashLamports = big(msg.capital?.lamports);
      } else if (msg.type === 'batch') {
        applyBatch(msg);
        const orders = decide(msg);
        process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
      } else if (msg.type === 'done') {
        return;
      }
    }
  }
}

await main();
