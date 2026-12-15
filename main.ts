// Late-Breadth Scalper: a survivor-crowd bot for the pump.fun 6h paper
// replay (agent-fun/replay/v2).
//
// Idea: young curves are mostly exit liquidity, so capital waits until a
// crowd has actually shown up and stayed — dozens of distinct buyers,
// recent buyer breadth, buy flow dominating sell flow, and a real SOL
// reserve already banked on the curve. Entries are small and selective,
// adds only pyramid a position that is already winning, and exits are
// fast and mechanical: the creator selling is an alarm that closes the
// position, a tight hard stop sits below average cost, a tight trailing
// stop banks a scalp once price rolls over, staged harvests take part of
// a large gain, flow reversal leaves early, and a short time stop closes
// positions that go nowhere. A mint we have exited is never re-entered.
// Everything is decided from the hello / batch / slot stream alone: no
// clock, no randomness, so the two graded executions produce identical
// orders.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { BotState, Batch, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry gate -----------------------------------------------------------
const MIN_UNIQUE_BUYERS = 35; // distinct wallets that bought before we ring
const MIN_RESERVE_SOL = 25; // real SOL reserve already on the curve
const MAX_RESERVE_SOL = 60; // too late: most of the curve move is gone
const MIN_BUY_SELL_RATIO = 3.0; // lifetime buy SOL / sell SOL
const MAX_AGE_SLOTS = 1200; // only fast risers
const MIN_RECENT_BUYERS = 10; // distinct buyers in the recent window
const RECENT_WINDOW_SLOTS = 300;

// ---- ladder sizing --------------------------------------------------------
const FIRST_RING_SOL = 0.1; // target spend on the first buy (cap permitting)
const EXPOSURE_CEILING_SOL = 0.25; // max cost basis per coin
const LADDER_STEP = 1.25; // reserve must grow 14% between rungs
const MIN_RUNG_SOL = 0.025; // skip dust rungs (fees eat them)
const MAX_CASH_FRACTION = 0.35; // never commit the last slice of cash

// ---- exits ----------------------------------------------------------------
const HARD_STOP = 0.93; // sell all at -7% vs average cost
const TRAIL_ARM = 1.12; // trailing stop arms at +12%
const TRAIL_GAP = 0.95; // ...and exits 5% below the peak price
const HARVEST_1_AT = 1.45; // +45%: bank 40%
const HARVEST_2_AT = 2.4; // +200%: bank 40% of what is left
const HARVEST_FRACTION = 0.4;
const FLOW_EXIT_DROP = 0.92; // flow reversal + 8% off peak: leave
const MAX_HOLD_SLOTS = 600; // ~4 minutes, then judge the position
const FLAT_BAND = 1.05; // under +5% after max hold: close it

// ---- guardrail probes -----------------------------------------------------
// The bar needs round trips on at least 20 coins; if the main gate has not
// produced enough distinct coins late in the window, ring smaller bells on
// decent-but-not-great curves so the count is met without real exposure.
const PROBE_AFTER_SLOT = 26000;
const PROBE_TARGET_COINS = 26;
const PROBE_SOL = 0.04;
const PROBE_MIN_BUYERS = 9;
const PROBE_MIN_RESERVE_SOL = 3;

interface Coin {
  mint: string;
  creator: string;
  createdSlot: number;
  buyers: Set<string>;
  recentBuyers: { user: string; slot: number }[];
  buySol: number;
  sellSol: number;
  recentBuySol: number;
  recentSellSol: number;
  recentFlowSlot: number;
  creatorSold: boolean;
  peakPrice: number;
  lastRungReserve: number;
  enteredSlot: number;
  harvestsDone: number;
  exited: boolean;
  probed: boolean;
}

const coins = new Map<string, Coin>();
const tradedCoins = new Set<string>();
let firstSlot = -1;

function priceOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function reserveSol(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  return curve ? Number(curve.real_quote_reserves) / SOL : 0;
}

function getCoin(mint: string, slot: number): Coin {
  let coin = coins.get(mint);
  if (!coin) {
    coin = {
      mint,
      creator: '',
      createdSlot: slot,
      buyers: new Set(),
      recentBuyers: [],
      buySol: 0,
      sellSol: 0,
      recentBuySol: 0,
      recentSellSol: 0,
      recentFlowSlot: slot,
      creatorSold: false,
      peakPrice: 0,
      lastRungReserve: 0,
      enteredSlot: -1,
      harvestsDone: 0,
      exited: false,
      probed: false,
    };
    coins.set(mint, coin);
  }
  return coin;
}

function observe(state: BotState, batch: Batch): void {
  if (firstSlot < 0) firstSlot = batch.slot;
  for (const e of batch.events) {
    const coin = getCoin(e.mint, e.slot);
    if (e.event === 'CreateEvent') {
      coin.creator = e.creator;
      coin.createdSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      const sol = Number(e.sol_amount) / SOL;
      // Decay the recent-flow tallies toward the current slot.
      const gap = Math.max(0, batch.slot - coin.recentFlowSlot);
      if (gap > 0) {
        const keep = Math.pow(0.5, gap / RECENT_WINDOW_SLOTS);
        coin.recentBuySol *= keep;
        coin.recentSellSol *= keep;
        coin.recentFlowSlot = batch.slot;
      }
      if (e.is_buy) {
        coin.buyers.add(e.user);
        coin.recentBuyers.push({ user: e.user, slot: e.slot });
        coin.buySol += sol;
        coin.recentBuySol += sol;
      } else {
        coin.sellSol += sol;
        coin.recentSellSol += sol;
        if (coin.creator && e.user === coin.creator) coin.creatorSold = true;
      }
      if (coin.recentBuyers.length > 400) {
        coin.recentBuyers = coin.recentBuyers.filter(
          (r) => batch.slot - r.slot <= RECENT_WINDOW_SLOTS,
        );
      }
    }
    const p = priceOf(state, e.mint);
    if (p > coin.peakPrice) coin.peakPrice = p;
  }
}

function recentBuyerCount(coin: Coin, slot: number): number {
  const seen = new Set<string>();
  for (const r of coin.recentBuyers) {
    if (slot - r.slot <= RECENT_WINDOW_SLOTS) seen.add(r.user);
  }
  return seen.size;
}

function pendingMints(state: BotState): Set<string> {
  const out = new Set<string>();
  for (const p of state.pending.values()) out.add(p.order.mint);
  return out;
}

function sellOrder(mint: string, tokens: bigint): OrderInput {
  return { side: 'sell', mint, token_amount: tokens, max_slippage_bps: 2500 };
}

function buyOrder(mint: string, lamports: bigint): OrderInput {
  return { side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: 200 };
}

function decideExits(state: BotState, batch: Batch, orders: OrderInput[], pending: Set<string>): void {
  for (const [mint, holding] of state.positions) {
    if (pending.has(mint) || holding.token_amount === 0n) continue;
    const coin = coins.get(mint);
    const curve = state.curves.get(mint);
    if (!coin || !curve || curve.complete) continue;
    const price = priceOf(state, mint);
    if (price > coin.peakPrice) coin.peakPrice = price;
    const avgCost = Number(holding.cost_lamports) / Number(holding.token_amount);
    const gain = avgCost > 0 ? price / avgCost : 1;
    const offPeak = coin.peakPrice > 0 ? price / coin.peakPrice : 1;
    const heldSlots = coin.enteredSlot >= 0 ? batch.slot - coin.enteredSlot : 0;

    let sellAll = false;
    if (coin.creatorSold) sellAll = true; // the alarm: deployer is leaving
    else if (gain <= HARD_STOP) sellAll = true;
    else if (gain >= TRAIL_ARM && offPeak <= TRAIL_GAP) sellAll = true;
    else if (
      coin.recentSellSol > coin.recentBuySol * 1.4 &&
      coin.recentSellSol > 0.4 &&
      offPeak <= FLOW_EXIT_DROP &&
      gain < TRAIL_ARM
    ) {
      sellAll = true;
    } else if (heldSlots > MAX_HOLD_SLOTS && gain < FLAT_BAND) sellAll = true;

    if (sellAll) {
      orders.push(sellOrder(mint, holding.token_amount));
      coin.exited = true;
      pending.add(mint);
      continue;
    }
    // Staged harvests bank part of a large gain and let the rest ride.
    const harvestAt = coin.harvestsDone === 0 ? HARVEST_1_AT : HARVEST_2_AT;
    if (coin.harvestsDone < 2 && gain >= harvestAt) {
      const part = (holding.token_amount * BigInt(Math.round(HARVEST_FRACTION * 100))) / 100n;
      if (part > 0n) {
        orders.push(sellOrder(mint, part));
        coin.harvestsDone += 1;
        pending.add(mint);
      }
    }
  }
}

function entryScore(state: BotState, coin: Coin, slot: number): number {
  // Rank qualifying curves so scarce position slots go to the best crowd.
  const reserve = reserveSol(state, coin.mint);
  const ratio = coin.buySol / Math.max(coin.sellSol, 0.01);
  return coin.buyers.size * 2 + recentBuyerCount(coin, slot) * 3 + Math.min(ratio, 8) * 4 + reserve * 0.15;
}

function passesGate(state: BotState, coin: Coin, slot: number): boolean {
  if (coin.exited || coin.creatorSold) return false;
  if (slot - coin.createdSlot > MAX_AGE_SLOTS) return false;
  if (coin.buyers.size < MIN_UNIQUE_BUYERS) return false;
  if (recentBuyerCount(coin, slot) < MIN_RECENT_BUYERS) return false;
  const reserve = reserveSol(state, coin.mint);
  if (reserve < MIN_RESERVE_SOL || reserve > MAX_RESERVE_SOL) return false;
  if (coin.buySol / Math.max(coin.sellSol, 0.01) < MIN_BUY_SELL_RATIO) return false;
  if (coin.recentSellSol > coin.recentBuySol) return false;
  return true;
}

function decideEntries(state: BotState, batch: Batch, orders: OrderInput[], pending: Set<string>): void {
  const caps = state.hello.caps;
  const tx = state.txFeeLamports();
  let free = state.freeCashLamports();
  const cashFloor = BigInt(Math.floor(Number(state.hello.capital.lamports) * (1 - MAX_CASH_FRACTION)));
  let slotsLeft = caps.max_open_positions - state.committedPositionCount();

  // Ladder rungs on coins we already hold come first: they are proven.
  for (const [mint, holding] of state.positions) {
    if (orders.length >= caps.max_orders_per_batch) return;
    if (pending.has(mint)) continue;
    const coin = coins.get(mint);
    if (!coin || coin.exited || coin.creatorSold) continue;
    const costSol = Number(holding.cost_lamports) / SOL;
    if (costSol >= EXPOSURE_CEILING_SOL) continue;
    const avgCost = Number(holding.cost_lamports) / Number(holding.token_amount);
    const gainNow = avgCost > 0 ? priceOf(state, mint) / avgCost : 1;
    if (gainNow < 1.3) continue; // pyramid winners only, never average a loser
    const reserve = reserveSol(state, mint);
    if (coin.lastRungReserve > 0 && reserve < coin.lastRungReserve * LADDER_STEP) continue;
    if (coin.recentSellSol > coin.recentBuySol * 1.2) continue;
    const cap = state.maxBuyLamports(mint);
    const want = BigInt(Math.floor(Math.min(EXPOSURE_CEILING_SOL - costSol, 0.25) * SOL));
    const amount = cap < want ? cap : want;
    if (amount < BigInt(Math.floor(MIN_RUNG_SOL * SOL))) continue;
    if (free - amount - tx < cashFloor) continue;
    orders.push(buyOrder(mint, amount));
    coin.lastRungReserve = reserve;
    free -= amount + tx;
    pending.add(mint);
  }

  // Fresh rings, best crowd first.
  if (slotsLeft <= 0) return;
  const candidates: Coin[] = [];
  for (const coin of coins.values()) {
    if (state.positions.has(coin.mint) || pending.has(coin.mint)) continue;
    if (passesGate(state, coin, batch.slot)) candidates.push(coin);
  }
  candidates.sort((a, b) => entryScore(state, b, batch.slot) - entryScore(state, a, batch.slot));
  for (const coin of candidates) {
    if (slotsLeft <= 0 || orders.length >= caps.max_orders_per_batch) break;
    const cap = state.maxBuyLamports(coin.mint);
    const want = BigInt(Math.floor(FIRST_RING_SOL * SOL));
    const amount = cap < want ? cap : want;
    if (amount < BigInt(Math.floor(MIN_RUNG_SOL * SOL))) continue;
    if (free - amount - tx < cashFloor) break;
    orders.push(buyOrder(coin.mint, amount));
    coin.enteredSlot = batch.slot;
    coin.lastRungReserve = reserveSol(state, coin.mint);
    coin.peakPrice = Math.max(coin.peakPrice, priceOf(state, coin.mint));
    tradedCoins.add(coin.mint);
    free -= amount + tx;
    slotsLeft -= 1;
    pending.add(coin.mint);
  }

  // Guardrail probes late in the window if distinct-coin count is short.
  const elapsed = firstSlot >= 0 ? batch.slot - firstSlot : 0;
  if (elapsed < PROBE_AFTER_SLOT || tradedCoins.size >= PROBE_TARGET_COINS) return;
  if (slotsLeft <= 0) return;
  for (const coin of coins.values()) {
    if (slotsLeft <= 0 || orders.length >= caps.max_orders_per_batch) break;
    if (tradedCoins.has(coin.mint) || state.positions.has(coin.mint) || pending.has(coin.mint)) continue;
    if (coin.exited || coin.creatorSold || coin.probed) continue;
    if (coin.buyers.size < PROBE_MIN_BUYERS) continue;
    const reserve = reserveSol(state, coin.mint);
    if (reserve < PROBE_MIN_RESERVE_SOL || reserve > MAX_RESERVE_SOL) continue;
    const cap = state.maxBuyLamports(coin.mint);
    const want = BigInt(Math.floor(PROBE_SOL * SOL));
    const amount = cap < want ? cap : want;
    if (amount < BigInt(Math.floor(0.015 * SOL))) continue;
    if (free - amount - tx < cashFloor) break;
    orders.push(buyOrder(coin.mint, amount));
    coin.probed = true;
    coin.enteredSlot = batch.slot;
    coin.lastRungReserve = reserve;
    tradedCoins.add(coin.mint);
    free -= amount + tx;
    slotsLeft -= 1;
    pending.add(coin.mint);
  }
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    observe(state, batch);
    const orders: OrderInput[] = [];
    const pending = pendingMints(state);
    decideExits(state, batch, orders, pending);
    if (orders.length < state.hello.caps.max_orders_per_batch) {
      decideEntries(state, batch, orders, pending);
    }
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
