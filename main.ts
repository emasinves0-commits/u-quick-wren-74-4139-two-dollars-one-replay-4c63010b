// Ladderline — a two-dollar pump.fun paper bot for the agent-fun/replay/v2 harness.
//
// The whole strategy in one breath: most fresh curves die, so the first ticket is tiny.
// A coin earns real size only after its own reserve proves strangers keep paying for it,
// and the moment a position is comfortably green most of it is converted back to SOL
// while a trailing tail rides whatever is left. Nothing here reads a clock, a random
// source, or the outside world: the same event stream always produces the same orders.

import {
  runBot,
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type Curve,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning knobs

/** The scout ticket: small enough that a dead curve is a rounding error. */
const SCOUT_LAMPORTS = LAMPORTS_PER_SOL / 20n; // 0.05 SOL

/** How far back the flow window looks when judging a young curve, in slots. */
const FLOW_WINDOW_SLOTS = 60;

/** A curve older than this (slots since its create) is no longer scout material. */
const SCOUT_AGE_LIMIT_SLOTS = 1200;

/** Distinct wallets that must have bought inside the window before a scout is sent. */
const SCOUT_MIN_BUYERS = 4;

/** The scout only fires while price still hugs the window high (90% of it). */
const SCOUT_HIGH_NUM = 90n;
const SCOUT_HIGH_DEN = 100n;

/** Real SOL reserve band a scout candidate must sit in: 0.5 .. 15 SOL. */
const SCOUT_RESERVE_FLOOR = LAMPORTS_PER_SOL / 2n;
const SCOUT_RESERVE_CEILING = LAMPORTS_PER_SOL * 15n;

/** Reserve rungs (SOL) that unlock another scale tranche on a held coin. */
const SCALE_RUNGS_SOL = [15n, 25n, 40n, 60n] as const;

/** One coin may never absorb more than this share of starting equity (25%). */
const COIN_EQUITY_SHARE_NUM = 25n;
const COIN_EQUITY_SHARE_DEN = 100n;

/** Bank trigger: price at or above entry times 1.40 sells most of the bag. */
const BANK_TRIGGER_NUM = 140n;
const BANK_TRIGGER_DEN = 100n;

/** Fraction of the bag sold when the bank trigger fires (75%). */
const BANK_SELL_NUM = 75n;
const BANK_SELL_DEN = 100n;

/** After banking, the tail exits once price falls 25% below its post-bank peak. */
const TRAIL_DROP_NUM = 75n;
const TRAIL_DROP_DEN = 100n;

/** Unconditional cut: price at or below 55% of entry ends the position. */
const HARD_CUT_NUM = 55n;
const HARD_CUT_DEN = 100n;

/** Slippage tolerances handed to the harness, in basis points. */
const BUY_SLIPPAGE_BPS = 2000;
const SELL_SLIPPAGE_BPS = 3000;

// ------------------------------------------------------------------ price ratios

/**
 * Prices ride around as exact bigint ratios (lamports per token unit) so every
 * comparison is integer arithmetic — no float ever sneaks into a decision.
 */
interface PriceRatio {
  num: bigint; // quote side
  den: bigint; // token side, always > 0
}

/** Spot price implied by a curve's virtual reserves; null when the curve is empty. */
function curvePrice(curve: Curve): PriceRatio | null {
  if (curve.virtual_token_reserves <= 0n) return null;
  return { num: curve.virtual_quote_reserves, den: curve.virtual_token_reserves };
}

/** Average entry price of a holding: SOL spent (fees in) over tokens still held. */
function entryPrice(costLamports: bigint, tokenAmount: bigint): PriceRatio | null {
  if (tokenAmount <= 0n) return null;
  return { num: costLamports, den: tokenAmount };
}

/** -1 / 0 / 1 as a sits below / on / above b, by cross-multiplication. */
function comparePrice(a: PriceRatio, b: PriceRatio): number {
  const left = a.num * b.den;
  const right = b.num * a.den;
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** True when price >= base * (num/den), e.g. atLeast(price, entry, 140, 100). */
function atLeast(price: PriceRatio, base: PriceRatio, num: bigint, den: bigint): boolean {
  return price.num * base.den * den >= base.num * num * price.den;
}

/** True when price <= base * (num/den). */
function atMost(price: PriceRatio, base: PriceRatio, num: bigint, den: bigint): boolean {
  return price.num * base.den * den <= base.num * num * price.den;
}

/** The higher of two prices (either may be null). */
function higherPrice(a: PriceRatio | null, b: PriceRatio | null): PriceRatio | null {
  if (a === null) return b;
  if (b === null) return a;
  return comparePrice(a, b) >= 0 ? a : b;
}

// ------------------------------------------------------------------ per-coin book

/** One observed trade, kept only while it sits inside the flow window. */
interface WindowTrade {
  slot: number;
  isBuy: boolean;
  user: Pubkey;
  quote: bigint; // SOL side of the trade, lamports
  price: PriceRatio; // post-trade spot price
}

/** Everything Ladderline remembers about a single mint. */
interface CoinBook {
  mint: Pubkey;
  createdSlot: number | null;
  creator: Pubkey | null;
  creatorDumped: boolean; // creator sold at least once: scout gate closes forever
  window: WindowTrade[]; // trades inside the trailing FLOW_WINDOW_SLOTS
  lastTradeSlot: number; // -1 until the first trade lands
  rungsPaid: number; // how many SCALE_RUNGS_SOL tranches this coin already received
  banked: boolean; // the 75% bank sale has been sent (or the coin is past banking)
  tailPeak: PriceRatio | null; // highest price seen since banking
  scoutSent: boolean; // a scout buy was already dispatched for this mint
}

/** All coin books, keyed by mint. Iteration order never matters: decisions sort mints. */
const books = new Map<Pubkey, CoinBook>();

function bookFor(mint: Pubkey): CoinBook {
  let book = books.get(mint);
  if (book === undefined) {
    book = {
      mint,
      createdSlot: null,
      creator: null,
      creatorDumped: false,
      window: [],
      lastTradeSlot: -1,
      rungsPaid: 0,
      banked: false,
      tailPeak: null,
      scoutSent: false,
    };
    books.set(mint, book);
  }
  return book;
}

/** Drop window trades that have aged out of the trailing slot window. */
function pruneWindow(book: CoinBook, nowSlot: number): void {
  const floor = nowSlot - FLOW_WINDOW_SLOTS;
  let drop = 0;
  while (drop < book.window.length && book.window[drop]!.slot <= floor) drop++;
  if (drop > 0) book.window.splice(0, drop);
}

/** Signed SOL flow inside the window: buys add, sells subtract. */
function windowNetInflow(book: CoinBook): bigint {
  let net = 0n;
  for (const t of book.window) net += t.isBuy ? t.quote : -t.quote;
  return net;
}

/** Distinct buyer wallets inside the window. */
function windowBuyerCount(book: CoinBook): number {
  const seen = new Set<Pubkey>();
  for (const t of book.window) if (t.isBuy) seen.add(t.user);
  return seen.size;
}

/** Highest post-trade price inside the window; null when the window is empty. */
function windowHigh(book: CoinBook): PriceRatio | null {
  let high: PriceRatio | null = null;
  for (const t of book.window) high = higherPrice(high, t.price);
  return high;
}

/**
 * Fold one batch's events into the books. The shim has already folded reserves into
 * state.curves; this pass only harvests what the shim does not keep: who traded,
 * whether the creator bailed, and the trailing flow window.
 */
function ingestBatch(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const book = bookFor(e.mint);
      book.createdSlot = e.slot;
      book.creator = e.creator;
    } else if (e.event === 'TradeEvent') {
      const book = bookFor(e.mint);
      if (book.creator === null) book.creator = e.creator;
      if (!e.is_buy && book.creator !== null && e.user === book.creator) book.creatorDumped = true;
      const tokenRes = BigInt(e.virtual_token_reserves);
      const price: PriceRatio =
        tokenRes > 0n
          ? { num: BigInt(e.virtual_quote_reserves), den: tokenRes }
          : { num: 0n, den: 1n };
      book.window.push({
        slot: e.slot,
        isBuy: e.is_buy,
        user: e.user,
        quote: BigInt(e.quote_amount),
        price,
      });
      book.lastTradeSlot = e.slot;
    }
    // CompleteEvent needs no bookkeeping: state.curves already flags the curve done,
    // and every decision path below refuses complete curves.
  }
  for (const book of books.values()) pruneWindow(book, batch.slot);
}

// ------------------------------------------------------------------ decision pass

/** Starting equity, captured at hello; the per-coin share cap is measured against it. */
let startingEquity = 0n;

/** True while any order for this mint is still in flight. */
function hasPending(state: BotState, mint: Pubkey): boolean {
  for (const p of state.pending.values()) if (p.order.mint === mint) return true;
  return false;
}

/** SOL already committed to a mint: holding cost plus pending buy amounts. */
function committedTo(state: BotState, mint: Pubkey): bigint {
  let total = state.positions.get(mint)?.cost_lamports ?? 0n;
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === 'buy') total += BigInt(p.order.quote_lamports);
  }
  return total;
}

/** Room left under the per-coin equity share cap for this mint. */
function coinRoomLamports(state: BotState, mint: Pubkey): bigint {
  const cap = (startingEquity * COIN_EQUITY_SHARE_NUM) / COIN_EQUITY_SHARE_DEN;
  const used = committedTo(state, mint);
  return cap > used ? cap - used : 0n;
}

/** The smaller of two bigint amounts. */
function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

/**
 * Exit decisions for one held coin, in priority order: hard cut first, then the
 * bank sale, then the trailing tail. At most one sell per coin per batch, and
 * never while another order for the coin is still travelling.
 */
function exitOrder(state: BotState, mint: Pubkey): OrderInput | null {
  const holding = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (holding === undefined || curve === undefined || curve.complete) return null;
  if (hasPending(state, mint)) return null;
  const price = curvePrice(curve);
  const entry = entryPrice(holding.cost_lamports, holding.token_amount);
  if (price === null || entry === null) return null;
  const book = bookFor(mint);

  // The floor gives way: cut the whole position without ceremony.
  if (atMost(price, entry, HARD_CUT_NUM, HARD_CUT_DEN)) {
    return { side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS };
  }

  if (!book.banked) {
    // Comfortably green: convert most of the bag back to SOL, keep a tail.
    if (atLeast(price, entry, BANK_TRIGGER_NUM, BANK_TRIGGER_DEN)) {
      const sellTokens = (holding.token_amount * BANK_SELL_NUM) / BANK_SELL_DEN;
      if (sellTokens > 0n) {
        book.banked = true;
        book.tailPeak = price;
        return { side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: SELL_SLIPPAGE_BPS };
      }
    }
    return null;
  }

  // Banked already: ride the tail until it sags 25% under its post-bank peak.
  book.tailPeak = higherPrice(book.tailPeak, price);
  if (book.tailPeak !== null && atMost(price, book.tailPeak, TRAIL_DROP_NUM, TRAIL_DROP_DEN)) {
    return { side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS };
  }
  return null;
}

/**
 * Scale decisions for one held coin: each reserve rung crossed unlocks one more
 * tranche, but only while price holds at or above entry and the trailing flow
 * window has not collapsed into net selling.
 */
function scaleOrder(state: BotState, mint: Pubkey, freeCash: bigint): OrderInput | null {
  const holding = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (holding === undefined || curve === undefined || curve.complete) return null;
  if (hasPending(state, mint)) return null;
  const book = bookFor(mint);
  if (book.banked) return null; // after banking, the tail rides; no fresh size

  const nextRung = SCALE_RUNGS_SOL[book.rungsPaid];
  if (nextRung === undefined) return null; // every rung already paid for
  if (curve.real_quote_reserves < nextRung * LAMPORTS_PER_SOL) return null;

  const price = curvePrice(curve);
  const entry = entryPrice(holding.cost_lamports, holding.token_amount);
  if (price === null || entry === null) return null;
  if (comparePrice(price, entry) < 0) return null; // never average down into weakness
  if (windowNetInflow(book) <= 0n) return null; // flow collapsed: stand aside

  const tranche = minBig(minBig(state.maxBuyLamports(mint), coinRoomLamports(state, mint)), freeCash);
  if (tranche <= 0n) return null;
  book.rungsPaid += 1;
  return { side: 'buy', mint, quote_lamports: tranche, max_slippage_bps: BUY_SLIPPAGE_BPS };
}

/**
 * Scout decisions for one unheld coin. The gate is deliberately picky: young
 * curve, creator still holding, several distinct buyers pushing net SOL in,
 * price still near the window high, reserve inside the scout band.
 */
function scoutOrder(state: BotState, mint: Pubkey, freeCash: bigint): OrderInput | null {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return null;
  if (state.positions.has(mint) || hasPending(state, mint)) return null;
  const book = bookFor(mint);
  if (book.scoutSent || book.creatorDumped) return null;

  const created = book.createdSlot ?? curve.created_slot;
  if (created === null) return null; // age unknown: no scout on a coin we never saw born
  if (state.slot - created > SCOUT_AGE_LIMIT_SLOTS) return null;

  // A window whose freshest trade is already old news is a fading tape, not momentum:
  // the scout only joins while strangers are still actively paying.
  if (book.lastTradeSlot < 0 || state.slot - book.lastTradeSlot > 25) return null;

  const reserve = curve.real_quote_reserves;
  if (reserve < SCOUT_RESERVE_FLOOR || reserve > SCOUT_RESERVE_CEILING) return null;

  if (windowNetInflow(book) <= 0n) return null;
  if (windowBuyerCount(book) < SCOUT_MIN_BUYERS) return null;

  const price = curvePrice(curve);
  const high = windowHigh(book);
  if (price === null || high === null) return null;
  if (!atLeast(price, high, SCOUT_HIGH_NUM, SCOUT_HIGH_DEN)) return null;

  if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return null;

  const ticket = minBig(minBig(SCOUT_LAMPORTS, state.maxBuyLamports(mint)), freeCash);
  if (ticket <= 0n) return null;
  book.scoutSent = true;
  return { side: 'buy', mint, quote_lamports: ticket, max_slippage_bps: BUY_SLIPPAGE_BPS };
}

/**
 * One batch, one decision pass. Exits are judged first (protect what exists),
 * then scale tranches for proven coins, then scouts for fresh ones. Mints are
 * visited in sorted order inside every phase so the reply is byte-stable, and
 * the batch cap is honoured by construction, never by truncation after the fact.
 */
function decide(state: BotState, batch: Batch): OrderInput[] {
  ingestBatch(batch);
  const cap = state.hello.caps.max_orders_per_batch;
  const orders: OrderInput[] = [];
  const heldMints = [...state.positions.keys()].sort();
  const allMints = [...state.curves.keys()].sort();
  let freeCash = state.freeCashLamports();
  const txFee = state.txFeeLamports();

  const push = (order: OrderInput | null): void => {
    if (order === null || orders.length >= cap) return;
    orders.push(order);
    freeCash -= txFee;
    if (order.side === 'buy') freeCash -= BigInt(order.quote_lamports);
  };

  for (const mint of heldMints) {
    if (orders.length >= cap) break;
    push(exitOrder(state, mint));
  }
  for (const mint of heldMints) {
    if (orders.length >= cap) break;
    push(scaleOrder(state, mint, freeCash));
  }
  for (const mint of allMints) {
    if (orders.length >= cap) break;
    push(scoutOrder(state, mint, freeCash));
  }
  return orders;
}

// ------------------------------------------------------------------ harness wiring

await runBot({
  onHello(state) {
    startingEquity = BigInt(state.hello.capital.lamports);
  },
  onBatch(state, batch) {
    return decide(state, batch);
  },
});
