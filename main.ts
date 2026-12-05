// Ladderline: a pump.fun bonding-curve paper bot for agent-fun/replay/v2.
//
// The harness sends a hello (capital, caps, fees, latency), then one batch
// per slot carrying that slot's events, marks and fills; the bot answers
// each batch with orders that fill two slots later. Everything below is a
// pure function of that stream: no clock, no randomness, no I/O, so two
// runs over the same data produce byte-identical order logs.
//
// Why this shape. On the frozen dev window (24h of pump.fun chain data,
// 1,222 sampled coins, 35 completions) the arithmetic of the curve is
// brutal and asymmetric: a coin bought at 5 SOL of real reserve finishes
// at a median 0.71x and dies, but the few percent that complete pay a
// median 8.4x, and completion odds climb steeply with reserve (a coin at
// 40 SOL of real reserve completes about 46% of the time, at 60 SOL
// about 74%). Round-trip curve fees alone are 2.5%, so small quick trades
// bleed. The bot therefore refuses to bet big early:
//
//   1. Probe. A small 0.08 SOL buy on young coins whose last 60 slots
//      show broad, rising buy flow (net inflow, several distinct buyers,
//      price near its window high, creator still holding). Probes are
//      cheap options plus guardrail breadth.
//   2. Scale. Only held coins earn more capital, and only as the curve
//      proves itself: each real-reserve milestone crossed (8 / 15 / 25 / 40 /
//      60 SOL) while the price holds at or above the average entry and
//      flow has not collapsed unlocks one more tranche, sized at the 1%
//      order cap and bounded by a per-coin share of current equity, so
//      winners compound and losers stay small.
//   3. Bank and trail. The first time the price is up 30% over the
//      average entry, 60% is sold (dev-window coins peak at a median
//      +40% and then die, so the peak is banked early); the remainder trails
//      30% below its peak price for the rare runner that completes. A
//      hard stop, a creator-sell exit, a flow-collapse exit, a stall
//      exit and a max-hold exit bound the downside. Exits key on price
//      versus average entry, never on liquidation value: on a thin curve
//      the liquidation value whipsaws with price impact and shakes the
//      bot out of runners on the first dip.
//   4. Relaunch. A coin that crashes back under 1 SOL of reserve and
//      launches again is judged again: some of the window's biggest
//      completers are second launches after a full crash.
//   5. Pace. A guardrail pacer tracks filled coins against elapsed
//      slots and opens minimum-size probes when breadth lags the pace a
//      6-hour final window needs (>= 20 round trips of >= 0.01 SOL).
//
// Two lanes were built, backtested and removed on evidence: a pullback
// lane buying 15-40% dips on established coins (net -1.5 to -3.0 SOL,
// drawdown near the 50% guardrail: on a bonding curve a dip is usually
// a death, not a discount) and a late-entry lane for coins that outran
// the probe window (churn: hundreds of mediocre entries crowded the
// five slots). The probe/scale ladder plus relaunch re-judgement covers
// both cases without them.
//
// Sizing respects the caps by construction: buys never exceed
// state.maxBuyLamports (1% of real reserve), open positions never exceed
// caps.max_open_positions, and a reply never carries more than 12 orders.

import { runBot, type Batch, type Bot, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const BPS = 10_000n;

export interface Params {
  // Probe lane
  probeSol: number;
  probeMinReserveSol: number;
  probeMaxReserveSol: number;
  probeMinAge: number;
  flowWindow: number;
  probeMinNetSol: number;
  probeMinBuyers: number;
  probeMaxTopShare: number;
  probeMinPriceUp: number;
  probeNearHigh: number;
  creatorBuyMaxSol: number;
  probeSlipBps: number;
  probeRearmBelowSol: number;
  // Scale lane
  milestonesSol: number[];
  scaleMinPriceVsEntry: number;
  scaleMinFlowSol: number;
  equityFracPerCoin: number;
  scaleSlipBps: number;
  minTrancheSol: number;
  // Exits
  stopLoss: number;
  bankAt: number;
  bankFrac: number;
  trailGap: number;
  trailArm: number;
  flowExitSol: number;
  stallSlots: number;
  maxHoldSlots: number;
  probeCutLoss: number;
  probeCutSlots: number;
  sellSlipBps: number;
  // Pace / breadth
  paceTargetCoins: number;
  paceWindowSlots: number;
  paceProbeSol: number;
  paceProbeHoldSlots: number;
  paceProbeTp: number;
  paceProbeSl: number;
  // Global
  maxOrdersPerBatch: number;
  reserveSlotForScale: boolean;
}

export const DEFAULT_PARAMS: Params = {
  probeSol: 0.08,
  probeMinReserveSol: 1.5,
  probeMaxReserveSol: 8,
  probeMinAge: 20,
  flowWindow: 60,
  probeMinNetSol: 2.0,
  probeMinBuyers: 6,
  probeMaxTopShare: 0.6,
  probeMinPriceUp: 0.02,
  probeNearHigh: 0.9,
  creatorBuyMaxSol: 3,
  probeSlipBps: 150,
  probeRearmBelowSol: 1.0,
  milestonesSol: [8, 15, 25, 40, 60],
  scaleMinPriceVsEntry: 1.02,
  scaleMinFlowSol: -0.2,
  equityFracPerCoin: 0.3,
  scaleSlipBps: 600,
  minTrancheSol: 0.02,
  stopLoss: 0.25,
  bankAt: 0.3,
  bankFrac: 0.6,
  trailGap: 0.3,
  trailArm: 0.4,
  flowExitSol: -20,
  stallSlots: 1200,
  maxHoldSlots: 25000,
  probeCutLoss: 1,
  probeCutSlots: 250,
  sellSlipBps: 1000,
  paceTargetCoins: 32,
  paceWindowSlots: 100800,
  paceProbeSol: 0.0105,
  paceProbeHoldSlots: 400,
  paceProbeTp: 0.15,
  paceProbeSl: 0.08,
  maxOrdersPerBatch: 12,
  reserveSlotForScale: true,
};

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface CoinBook {
  createdSlot: number | null;
  creator: string | null;
  creatorBuySol: number;
  creatorSold: boolean;
  ticks: Tick[];
  lastTradeSlot: number;
  peakPrice: number;
  judged: boolean;
}

interface PositionBook {
  lane: 'probe' | 'pace';
  entrySlot: number;
  scalesFilled: number;
  scalePending: boolean;
  banked: boolean;
  peakPrice: number;
  exiting: boolean;
  abandoned: boolean;
}

const sol = (lamports: bigint): number => Number(lamports) / LAMPORTS;
const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

/** Net SOL a sale of `tokens` would pay right now, curve fees deducted. */
function liquidationLamports(tokens: bigint, vq: bigint, vt: bigint, protocolBps: bigint, creatorBps: bigint): bigint {
  if (tokens <= 0n || vt <= 0n || vq <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  const fee = ceilDiv(gross * protocolBps, BPS) + ceilDiv(gross * creatorBps, BPS);
  return gross > fee ? gross - fee : 0n;
}

/**
 * Most tokens whose sale gross stays within the curve's real SOL reserve.
 * Selling more is rejected (max_order_size): the curve cannot pay out SOL
 * it does not hold. Drained curves therefore need chunked exits.
 */
function maxSellTokens(vq: bigint, vt: bigint, rq: bigint): bigint {
  if (vq <= 0n || vt <= 0n || rq <= 0n) return 0n;
  const budget = (rq * 95n) / 100n;
  if (budget >= vq) return (1n << 62n);
  // gross(t) = t*vq/(vt+t) <= budget  =>  t <= budget*vt/(vq-budget)
  return (budget * vt) / (vq - budget);
}

export function createBot(p: Params = DEFAULT_PARAMS): Bot {
  const books = new Map<Pubkey, CoinBook>();
  const held = new Map<Pubkey, PositionBook>();
  const tradedCoins = new Set<Pubkey>();
  let firstSlot: number | null = null;

  const bookOf = (mint: Pubkey): CoinBook => {
    let b = books.get(mint);
    if (b === undefined) {
      b = { createdSlot: null, creator: null, creatorBuySol: 0, creatorSold: false, ticks: [], lastTradeSlot: -1, peakPrice: 0, judged: false };
      books.set(mint, b);
    }
    return b;
  };

  const priceOf = (state: BotState, mint: Pubkey): number => {
    const c = state.curves.get(mint);
    if (c === undefined || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  };

  /** Flow statistics over the last `window` slots of a coin's tape. */
  const flowStats = (b: CoinBook, now: number, window: number) => {
    let net = 0;
    let buys = 0;
    let firstPrice = 0;
    let high = 0;
    let lastBuy = false;
    const buyers = new Map<string, number>();
    for (let i = b.ticks.length - 1; i >= 0; i--) {
      const t = b.ticks[i]!;
      if (now - t.slot > window) break;
      firstPrice = t.price;
      if (t.price > high) high = t.price;
      if (t.buy) {
        buys++;
        net += t.sol;
        buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol);
      } else {
        net -= t.sol;
      }
      if (i === b.ticks.length - 1) lastBuy = t.buy;
    }
    let topShare = 0;
    let buyVol = 0;
    for (const v of buyers.values()) {
      buyVol += v;
      if (v > topShare) topShare = v;
    }
    topShare = buyVol > 0 ? topShare / buyVol : 1;
    return { net, buys, buyers: buyers.size, topShare, firstPrice, high, lastBuy };
  };

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    const protocolBps = BigInt(state.hello.fees.protocol_bps_fallback);
    const creatorBps = BigInt(state.hello.fees.creator_bps_fallback);

    // --- Fold this batch into the books: fills first, then events. ---
    const touched = new Set<Pubkey>();
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) tradedCoins.add(f.mint);
      // A rejected or failed exit must be retried, not forgotten. A
      // zero_amount refusal means the curve cannot pay even the fees:
      // the position is dust and further sells only spam the reply.
      if (f.side === 'sell' && f.status !== 'filled') {
        const pb = held.get(f.mint);
        if (pb !== undefined) {
          pb.exiting = false;
          if (f.reason === 'zero_amount') pb.abandoned = true;
        }
      }
      // A scale tranche counts only when it fills; a refusal retries next batch.
      if (f.side === 'buy') {
        const pb = held.get(f.mint);
        if (pb !== undefined && pb.scalePending) {
          if (f.status === 'filled') pb.scalesFilled++;
          pb.scalePending = false;
        }
        // A probe whose transaction failed (not a slippage refusal) never
        // tested the signal: forget the judgement so the coin is judged
        // again on the next batch instead of being lost to a coin flip.
        if (f.status === 'failed' && pb !== undefined && pb.lane === 'probe' && pb.scalesFilled === 0 && !state.positions.has(f.mint)) {
          held.delete(f.mint);
          bookOf(f.mint).judged = false;
        }
      }
      touched.add(f.mint);
    }
    for (const e of batch.events) {
      touched.add(e.mint);
      const b = bookOf(e.mint);
      // A coin that crashes back under 1 SOL of reserve and relaunches is a
      // new launch: re-arm its judgement. Some of the window's biggest
      // completers are second launches after a full crash. (A shallower
      // crash-relaunch probe was tested and removed: it churned slots and
      // cost more than it caught.)
      if (e.event === 'TradeEvent' && !state.positions.has(e.mint) && !held.has(e.mint)) {
        if (sol(BigInt(e.real_quote_reserves)) < p.probeRearmBelowSol) b.judged = false;
      }
      if (e.event === 'CreateEvent') {
        b.createdSlot = e.slot;
        b.creator = e.creator;
        b.lastTradeSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const price = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
        const amount = sol(BigInt(e.quote_amount));
        b.ticks.push({ slot: e.slot, buy: e.is_buy, sol: amount, user: e.user, price });
        if (b.ticks.length > 400) b.ticks.splice(0, b.ticks.length - 400);
        b.lastTradeSlot = e.slot;
        if (price > b.peakPrice) b.peakPrice = price;
        if (b.creator !== null && e.user === b.creator) {
          if (e.is_buy) b.creatorBuySol += amount;
          else b.creatorSold = true;
        }
        if (b.createdSlot === null) b.createdSlot = e.slot;
      }
    }

    const orders: OrderInput[] = [];
    let free = state.freeCashLamports();
    const pendingMints = new Set<Pubkey>();
    for (const pend of state.pending.values()) pendingMints.add(pend.order.mint);

    const equityLamports = (): bigint => {
      let total = state.cash;
      for (const [mint, h] of state.positions) {
        const c = state.curves.get(mint);
        if (c !== undefined) total += liquidationLamports(h.token_amount, c.virtual_quote_reserves, c.virtual_token_reserves, protocolBps, creatorBps);
      }
      return total;
    };

    const pushBuy = (mint: Pubkey, amount: bigint, slip: number): boolean => {
      if (orders.length >= p.maxOrdersPerBatch) return false;
      // Stay a hair under the per-reply size cap: decision reserves can differ by a lamport.
      const cap = state.maxBuyLamports(mint);
      const safeCap = (cap * 99n) / 100n;
      if (amount > safeCap) amount = safeCap;
      if (amount <= 0n || free < amount + tx) return false;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: slip });
      free -= amount + tx;
      pendingMints.add(mint);
      return true;
    };

    const pushSell = (mint: Pubkey, tokens: bigint): boolean => {
      if (orders.length >= p.maxOrdersPerBatch || tokens <= 0n) return false;
      const c = state.curves.get(mint);
      if (c !== undefined) {
        const maxT = maxSellTokens(c.virtual_quote_reserves, c.virtual_token_reserves, c.real_quote_reserves);
        if (maxT <= 0n) return false;
        if (tokens > maxT) tokens = maxT;
      }
      orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: p.sellSlipBps });
      free -= tx;
      pendingMints.add(mint);
      return true;
    };

    // --- 1. Exits on held positions. ---
    for (const [mint, h] of state.positions) {
      const pb = held.get(mint);
      if (pb === undefined) {
        held.set(mint, { lane: 'probe', entrySlot: slot, scalesFilled: 0, scalePending: false, banked: false, peakPrice: 0, exiting: false, abandoned: false });
        continue;
      }
      if (pendingMints.has(mint) || pb.abandoned) continue;
      const c = state.curves.get(mint);
      if (c === undefined || c.complete || h.cost_lamports === 0n) continue;
      // An exit already decided sells its next chunk (drained curves pay out in pieces).
      if (pb.exiting) {
        pushSell(mint, h.token_amount);
        continue;
      }
      const value = liquidationLamports(h.token_amount, c.virtual_quote_reserves, c.virtual_token_reserves, protocolBps, creatorBps);
      const ratio = Number(value) / Number(h.cost_lamports);
      const b = bookOf(mint);
      const age = slot - pb.entrySlot;
      const price = priceOf(state, mint);
      // Exits key on the marginal price versus average entry, not on the
      // liquidation ratio: on a thin curve the liquidation value whipsaws
      // with price impact and shakes the bot out of runners on the first dip.
      const avgEntry = Number(h.cost_lamports) / Number(h.token_amount);
      const priceRatio = avgEntry > 0 ? price / avgEntry : 1;
      // Track the peak PRICE, not the peak ratio: a scale fill raises the
      // average entry, and a ratio peak recorded against the old entry
      // would fire the trailing stop on the very next batch.
      if (price > pb.peakPrice) pb.peakPrice = price;
      const peakRatio = avgEntry > 0 ? pb.peakPrice / avgEntry : 1;

      let exitAll = false;
      if (b.creatorSold) exitAll = true;
      else if (priceRatio <= 1 - p.stopLoss || ratio <= 0.6) exitAll = true;
      else if (slot - b.lastTradeSlot > p.stallSlots && b.lastTradeSlot >= 0) exitAll = true;
      else if (age > p.maxHoldSlots) exitAll = true;
      else if (pb.lane === 'pace' && (ratio >= 1 + p.paceProbeTp || ratio <= 1 - p.paceProbeSl || age > p.paceProbeHoldSlots)) exitAll = true;
      else if (pb.lane === 'probe' && pb.scalesFilled === 0 && age > p.probeCutSlots && priceRatio < 1 - p.probeCutLoss) exitAll = true;
      else {
        const flow = flowStats(b, slot, p.flowWindow);
        if (flow.net < p.flowExitSol) exitAll = true;
      }
      if (!exitAll && pb.banked && peakRatio >= 1 + p.trailArm && priceRatio <= peakRatio * (1 - p.trailGap)) exitAll = true;

      if (exitAll) {
        if (pushSell(mint, h.token_amount)) pb.exiting = true;
        continue;
      }
      // Bank the median peak once, then let the remainder trail. A remainder
      // too small to ever pay its own exit fees is sold whole instead: dust
      // positions block one of the five slots until the replay ends.
      if (!pb.banked && pb.lane !== 'pace' && priceRatio >= 1 + p.bankAt) {
        const part = (h.token_amount * BigInt(Math.round(p.bankFrac * 10000))) / 10000n;
        const restValue = liquidationLamports(h.token_amount - part, c.virtual_quote_reserves, c.virtual_token_reserves, protocolBps, creatorBps);
        if (restValue < tx * 20n) {
          if (pushSell(mint, h.token_amount)) pb.exiting = true;
        } else if (part > 0n && part < h.token_amount && pushSell(mint, part)) {
          pb.banked = true;
        }
      }
    }
    // Forget books for positions that fully closed.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingMints.has(mint)) held.delete(mint);
    }

    const openCount = (): number => state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length;
    const equity = equityLamports();

    // --- 2. Scale held winners at reserve milestones. ---
    const scaleCandidates: { mint: Pubkey; reserve: number }[] = [];
    for (const [mint] of state.positions) {
      const pb = held.get(mint);
      if (pb === undefined || pb.exiting || pb.scalePending || pendingMints.has(mint)) continue;
      const c = state.curves.get(mint);
      if (c === undefined || c.complete) continue;
      const reserve = sol(c.real_quote_reserves);
      let hit = 0;
      for (const m of p.milestonesSol) if (reserve >= m) hit++;
      if (hit > pb.scalesFilled) scaleCandidates.push({ mint, reserve });
    }
    scaleCandidates.sort((a, b2) => b2.reserve - a.reserve);
    for (const cand of scaleCandidates) {
      const mint = cand.mint;
      const pb = held.get(mint)!;
      const h = state.positions.get(mint)!;
      const b = bookOf(mint);
      const price = priceOf(state, mint);
      // Average entry in lamports per token unit, the same units priceOf returns.
      const avgEntry = Number(h.cost_lamports) / Number(h.token_amount);
      if (avgEntry > 0 && price < avgEntry * p.scaleMinPriceVsEntry) continue;
      const flow = flowStats(b, slot, p.flowWindow);
      if (flow.net < p.scaleMinFlowSol) continue;
      const cap = state.maxBuyLamports(mint);
      const budget = (equity * BigInt(Math.round(p.equityFracPerCoin * 10000))) / 10000n - h.cost_lamports;
      let amount = cap < budget ? cap : budget;
      if (amount < BigInt(Math.round(p.minTrancheSol * LAMPORTS))) continue;
      if (pushBuy(mint, amount, p.scaleSlipBps)) pb.scalePending = true;
    }

    // --- 3. Probe lane on young momentum coins. ---
    const probeSlotLimit = p.reserveSlotForScale ? caps.max_open_positions - 1 : caps.max_open_positions;
    if (openCount() < probeSlotLimit) {
      const probes: { mint: Pubkey; score: number }[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingMints.has(mint) || held.has(mint)) continue;
        const c = state.curves.get(mint);
        if (c === undefined || c.complete) continue;
        const b = bookOf(mint);
        // One-shot judgement: a coin is judged once, on the first batch where
        // its reserve and age enter the probe window. Re-judging later buys
        // the top of a pop that already happened.
        if (b.judged) continue;
        const reserve = sol(c.real_quote_reserves);
        if (reserve < p.probeMinReserveSol) continue;
        if (b.createdSlot === null || slot - b.createdSlot < p.probeMinAge) continue;
        b.judged = true;
        if (reserve > p.probeMaxReserveSol) continue;
        if (b.creatorSold || b.creatorBuySol > p.creatorBuyMaxSol) continue;
        const price = priceOf(state, mint);
        const flow = flowStats(b, slot, p.flowWindow);
        if (flow.net < p.probeMinNetSol || flow.buyers < p.probeMinBuyers || flow.topShare > p.probeMaxTopShare) continue;
        if (flow.firstPrice > 0 && price < flow.firstPrice * (1 + p.probeMinPriceUp)) continue;
        if (flow.high > 0 && price < flow.high * p.probeNearHigh) continue;
        probes.push({ mint, score: flow.net });
      }
      probes.sort((a, b2) => b2.score - a.score);
      for (const cand of probes) {
        if (openCount() >= probeSlotLimit) break;
        const cap = state.maxBuyLamports(cand.mint);
        const want = BigInt(Math.round(p.probeSol * LAMPORTS));
        const amount = cap < want ? cap : want;
        if (amount < 10_000_000n) continue;
        if (pushBuy(cand.mint, amount, p.probeSlipBps)) {
          held.set(cand.mint, { lane: 'probe', entrySlot: slot, scalesFilled: 0, scalePending: false, banked: false, peakPrice: 0, exiting: false, abandoned: false });
        }
      }
    }

    // --- 4. Breadth pacer: minimum probes when coin pace lags. ---
    const elapsed = firstSlot === null ? 0 : slot - firstSlot;
    const expected = Math.floor((p.paceTargetCoins * elapsed) / p.paceWindowSlots);
    if (tradedCoins.size < expected && openCount() < caps.max_open_positions) {
      for (const mint of touched) {
        if (openCount() >= caps.max_open_positions || orders.length >= p.maxOrdersPerBatch) break;
        if (state.positions.has(mint) || pendingMints.has(mint) || held.has(mint) || tradedCoins.has(mint)) continue;
        const c = state.curves.get(mint);
        if (c === undefined || c.complete) continue;
        const cap = state.maxBuyLamports(mint);
        const want = BigInt(Math.round(p.paceProbeSol * LAMPORTS));
        if (cap < want) continue;
        const b = bookOf(mint);
        if (b.creatorSold) continue;
        const flow = flowStats(b, slot, p.flowWindow);
        if (flow.net <= 0) continue;
        if (pushBuy(mint, want, p.probeSlipBps)) {
          held.set(mint, { lane: 'pace', entrySlot: slot, scalesFilled: 0, scalePending: false, banked: false, peakPrice: 0, exiting: false, abandoned: false });
        }
      }
    }

    return orders;
  }

  return { onBatch };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await runBot(createBot());
}
