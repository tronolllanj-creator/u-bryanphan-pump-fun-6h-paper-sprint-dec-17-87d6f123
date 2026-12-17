/**
 * Dawn-scout momentum runner strategy with guardrail probes for make.fun replay harness.
 * Filters for broad early buying, rides runners with a trailing stop, and probes quiet mints.
 */
import {
  runBot,
  type BotState,
  type Batch,
  type OrderInput,
} from './vendor/makefun-bot.ts';

export interface Params {
  maxAge: number;
  minBuyers: number;
  maxBuyers: number;
  minDevBuy: number;
  maxDevBuy: number;
  minRealSol: number;
  maxRealSol: number;
  minRunupBps: number;
  maxRunupBps: number;
  flowWindow: number;
  minFlowLamports: number;
  minRecentBuyers: number;
  maxSellRatioBps: number;
  maxBigSellBps: number;
  skipDevSold: boolean;
  buySlippageBps: number;
  stakeLamports: number;
  minBuyLamports: number;
  maxAdds: number;
  addStepBps: number;
  addDelay: number;
  addLamports: number;
  addMinFlowLamports: number;
  trailArmBps: number;
  trailBps: number;
  slBps: number;
  maxHold: number;
  exitOnDevSell: boolean;
  staleSlots: number;
  exitFlowLamports: number;
  probeTarget: number;
  probeMinReserveSol: number;
  probeMaxReserveSol: number;
  probeNetFloorSol: number;
}

export const DEFAULT_PARAMS: Params = {
  maxAge: 2,
  minBuyers: 6,
  maxBuyers: 100,
  minDevBuy: 0,
  maxDevBuy: 500000000,
  minRealSol: 3000000000,
  maxRealSol: 30000000000,
  minRunupBps: 15000,
  maxRunupBps: 1000000,
  flowWindow: 10,
  minFlowLamports: 0,
  minRecentBuyers: 3,
  maxSellRatioBps: 10000,
  maxBigSellBps: 10000,
  skipDevSold: true,
  buySlippageBps: 10000,
  stakeLamports: 50000000,
  minBuyLamports: 5000000,
  maxAdds: 5,
  addStepBps: 3000,
  addDelay: 5,
  addLamports: 500000000,
  addMinFlowLamports: 0,
  trailArmBps: 1500,
  trailBps: 2500,
  slBps: 2000,
  maxHold: 50000,
  exitOnDevSell: true,
  staleSlots: 1000000,
  exitFlowLamports: 1000000000000,
  probeTarget: 30,
  // Lowered from 20 to 12 SOL to increase probe candidate supply while keeping price impact tiny
  probeMinReserveSol: 12,
  probeMaxReserveSol: 84,
  probeNetFloorSol: -0.5,
};

export function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  const denom = vt + tokens;
  if (denom <= 0n) return 0n;
  const gross = (tokens * vq) / denom;
  const fee = (gross * 125n + 9999n) / 10000n;
  const val = gross - fee;
  return val < 0n ? 0n : val;
}

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: string;
}

interface MintBook {
  mint: string;
  createSlot: number;
  creator: string;
  createVq: bigint;
  createVt: bigint;
  devBuy: bigint;
  buyers: Set<string>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: number;
  devSold: boolean;
  lastTradeSlot: number;
  ticks: Tick[];
  buysSent: number;
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
  done: boolean;
  complete: boolean;
}

interface HeldTracker {
  openedSlot: number;
  feesPaid: bigint;
  bestValue: bigint;
  devSoldAtOpen: boolean;
}

export function createStrategy(params: Partial<Params> = {}) {
  const p: Params = { ...DEFAULT_PARAMS, ...params };

  const books = new Map<string, MintBook>();
  const held = new Map<string, HeldTracker>();
  const openProbes = new Set<string>();
  const doneProbes = new Set<string>();

  let firstBlockTime: number | null = null;
  let latestBlockTime: number | null = null;

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      const slot = batch.slot;

      // 1) Update block times & ingest events
      for (const ev of batch.events) {
        const bt = ev.block_time;
        if (bt !== null && bt !== undefined) {
          if (firstBlockTime === null || bt < firstBlockTime) firstBlockTime = bt;
          if (latestBlockTime === null || bt > latestBlockTime) latestBlockTime = bt;
        }

        if (ev.event === 'CreateEvent') {
          if (!books.has(ev.mint)) {
            books.set(ev.mint, {
              mint: ev.mint,
              createSlot: ev.slot,
              creator: ev.creator,
              createVq: BigInt(ev.virtual_quote_reserves),
              createVt: BigInt(ev.virtual_token_reserves),
              devBuy: 0n,
              buyers: new Set<string>(),
              bought: 0n,
              soldByOthers: 0n,
              bigSellBps: 0n as unknown as number,
              devSold: false,
              lastTradeSlot: ev.slot,
              ticks: [],
              buysSent: 0,
              lastBuyVq: BigInt(ev.virtual_quote_reserves),
              lastBuyVt: BigInt(ev.virtual_token_reserves),
              lastBuySlot: ev.slot,
              done: false,
              complete: false,
            });
          }
        } else if (ev.event === 'TradeEvent') {
          let book = books.get(ev.mint);
          if (!book) {
            book = {
              mint: ev.mint,
              createSlot: ev.slot,
              creator: '',
              createVq: BigInt(ev.virtual_quote_reserves),
              createVt: BigInt(ev.virtual_token_reserves),
              devBuy: 0n,
              buyers: new Set<string>(),
              bought: 0n,
              soldByOthers: 0n,
              bigSellBps: 0,
              devSold: false,
              lastTradeSlot: ev.slot,
              ticks: [],
              buysSent: 0,
              lastBuyVq: BigInt(ev.virtual_quote_reserves),
              lastBuyVt: BigInt(ev.virtual_token_reserves),
              lastBuySlot: ev.slot,
              done: false,
              complete: false,
            };
            books.set(ev.mint, book);
          }

          book.lastTradeSlot = Math.max(book.lastTradeSlot, ev.slot);
          const solLamports = BigInt(ev.sol_amount);
          const isDev = book.creator && ev.user === book.creator;

          if (ev.slot === book.createSlot && isDev && ev.is_buy) {
            book.devBuy += solLamports;
          }
          if (isDev && !ev.is_buy) {
            book.devSold = true;
          }

          if (!ev.is_buy && !isDev) {
            book.soldByOthers += solLamports;
            const realQ = BigInt(ev.real_quote_reserves);
            if (realQ > 0n) {
              const bps = Number((solLamports * 10000n) / realQ);
              if (bps > book.bigSellBps) book.bigSellBps = bps;
            }
          }

          if (ev.is_buy && !isDev) {
            book.buyers.add(ev.user);
            book.bought += solLamports;
          }

          book.ticks.push({
            slot: ev.slot,
            isBuy: ev.is_buy,
            sol: solLamports,
            user: ev.user,
          });
          // keep last 40 slots ticks
          if (book.ticks.length > 200) book.ticks.shift();
        } else if (ev.event === 'CompleteEvent') {
          const book = books.get(ev.mint);
          if (book) {
            book.complete = true;
            book.done = true;
          }
        }
      }

      // 2) Handle fills
      for (const fill of batch.fills) {
        if (fill.client_id.startsWith('_')) {
          held.delete(fill.mint);
          if (openProbes.has(fill.mint)) {
            openProbes.delete(fill.mint);
            doneProbes.add(fill.mint);
          }
        }

        if (fill.status === 'filled') {
          if (fill.side === 'buy') {
            if (!held.has(fill.mint)) {
              const book = books.get(fill.mint);
              held.set(fill.mint, {
                openedSlot: slot,
                feesPaid: state.txFeeLamports(),
                bestValue: 0n,
                devSoldAtOpen: book ? book.devSold : false,
              });
            }
          } else if (fill.side === 'sell') {
            const h = held.get(fill.mint);
            if (h) {
              h.feesPaid += state.txFeeLamports();
            }
          }
        }
      }

      // Drop trackers whose position is gone with no pending buy/sell
      for (const [mint] of held.entries()) {
        const pos = state.positions.get(mint);
        const hasPos = pos && pos.token_amount > 0n;
        let hasPending = false;
        for (const pnd of state.pending.values()) {
          if (pnd.order.mint === mint) {
            hasPending = true;
            break;
          }
        }
        if (!hasPos && !hasPending) {
          held.delete(mint);
          if (openProbes.has(mint)) {
            openProbes.delete(mint);
            doneProbes.add(mint);
          }
        }
      }

      // 3) EXITS
      const maxOrders = state.hello.caps.max_orders_per_batch;
      for (const [mint, pos] of state.positions.entries()) {
        if (orders.length >= maxOrders) break;
        if (pos.token_amount <= 0n) continue;

        let vq = 0n;
        let vt = 0n;
        const mark = batch.marks.find((m) => m.mint === mint);
        if (mark) {
          vq = BigInt(mark.virtual_quote_reserves);
          vt = BigInt(mark.virtual_token_reserves);
        } else {
          const curve = state.curves.get(mint);
          if (curve) {
            vq = curve.virtual_quote_reserves;
            vt = curve.virtual_token_reserves;
          }
        }

        const val = sellValue(pos.token_amount, vq, vt) - state.txFeeLamports();
        const h = held.get(mint);
        const basis = pos.cost_lamports + (h ? h.feesPaid : 0n);

        if (h) {
          if (val > h.bestValue) h.bestValue = val;
        }

        const book = books.get(mint);
        const isOpenProbe = openProbes.has(mint);

        let shouldExit = false;
        if (isOpenProbe) {
          shouldExit = true;
        } else if (h) {
          const slVal = (basis * BigInt(10000 - p.slBps)) / 10000n;
          const armVal = (basis * BigInt(10000 + p.trailArmBps)) / 10000n;
          const trailVal = (h.bestValue * BigInt(10000 - p.trailBps)) / 10000n;

          if (val <= slVal) shouldExit = true;
          else if (h.bestValue >= armVal && val <= trailVal) shouldExit = true;
          else if (slot - h.openedSlot >= p.maxHold) shouldExit = true;
          else if (p.exitOnDevSell && book && book.devSold && !h.devSoldAtOpen) shouldExit = true;
          else if (book && slot - book.lastTradeSlot >= p.staleSlots) shouldExit = true;
          else {
            // recent net flow
            let flow = 0n;
            if (book) {
              const cutoff = slot - p.flowWindow;
              for (const t of book.ticks) {
                if (t.slot >= cutoff) {
                  if (t.isBuy) flow += t.sol;
                  else flow -= t.sol;
                }
              }
            }
            if (flow < -p.exitFlowLamports) shouldExit = true;
          }
        } else {
          // fallback if no tracker
          if (val <= (basis * BigInt(10000 - p.slBps)) / 10000n) shouldExit = true;
        }

        if (shouldExit) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: 10000,
          });
          if (book) book.done = true;
          if (isOpenProbe) {
            openProbes.delete(mint);
            doneProbes.add(mint);
          }
        }
      }

      // 4) MAIN ENTRIES + ADDS
      for (const [mint, book] of books.entries()) {
        if (orders.length >= maxOrders) break;
        if (book.done || book.complete) continue;

        // check curve reserves
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;
        const realQ = curve.real_quote_reserves;

        const age = slot - book.createSlot;
        const isHeld = held.has(mint);
        const hasPos = state.positions.has(mint) && (state.positions.get(mint)?.token_amount || 0n) > 0n;

        // Recent buyers & flow in window
        const flowCutoff = slot - p.flowWindow;
        let netFlow = 0n;
        const recentBuyersSet = new Set<string>();
        for (const t of book.ticks) {
          if (t.slot >= flowCutoff) {
            if (t.isBuy) {
              netFlow += t.sol;
              if (t.user !== book.creator) recentBuyersSet.add(t.user);
            } else {
              netFlow -= t.sol;
            }
          }
        }

        // First buy logic
        if (book.buysSent === 0 && !hasPos && !isHeld) {
          if (
            age <= p.maxAge &&
            state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length <
              state.hello.caps.max_open_positions &&
            realQ >= BigInt(p.minRealSol) &&
            realQ <= BigInt(p.maxRealSol) &&
            book.devBuy >= BigInt(p.minDevBuy) &&
            book.devBuy <= BigInt(p.maxDevBuy) &&
            book.buyers.size >= p.minBuyers &&
            book.buyers.size <= p.maxBuyers &&
            (book.bought === 0n || book.soldByOthers * 10000n <= book.bought * BigInt(p.maxSellRatioBps)) &&
            book.bigSellBps <= p.maxBigSellBps &&
            (!p.skipDevSold || !book.devSold)
          ) {
            // runup check
            const runupBps = (vq * book.createVt * 10000n) / (vt * book.createVq);
            if (
              runupBps >= BigInt(p.minRunupBps) &&
              runupBps <= BigInt(p.maxRunupBps) &&
              netFlow >= BigInt(p.minFlowLamports) &&
              recentBuyersSet.size >= p.minRecentBuyers
            ) {
              const maxBuy = state.maxBuyLamports(mint);
              const targetLamports = BigInt(p.stakeLamports);
              const buyAmt = targetLamports < maxBuy ? targetLamports : maxBuy;
              const fee = state.txFeeLamports();

              if (buyAmt >= BigInt(p.minBuyLamports) && state.freeCashLamports() >= buyAmt + fee) {
                orders.push({
                  side: 'buy',
                  mint,
                  quote_lamports: buyAmt,
                  max_slippage_bps: p.buySlippageBps,
                });
                book.buysSent++;
                book.lastBuyVq = vq;
                book.lastBuyVt = vt;
                book.lastBuySlot = slot;
              }
            }
          }
          if (p.skipDevSold && book.devSold) {
            book.done = true;
          }
        // Adds require the held tracker to exist
        } else if (book.buysSent > 0 && book.buysSent <= p.maxAdds && hasPos) {
          // Add logic
          let hasPending = false;
          for (const pnd of state.pending.values()) {
            if (pnd.order.mint === mint) {
              hasPending = true;
              break;
            }
          }

          if (!hasPending && slot - book.lastBuySlot >= p.addDelay) {
            // price check: vq/vt >= lastBuyVq/lastBuyVt * (1 + addStepBps/10000)
            const left = vq * book.lastBuyVt;
            const right = book.lastBuyVq * vt * BigInt(10000 + p.addStepBps);
            if (left * 10000n >= right && netFlow >= BigInt(p.addMinFlowLamports)) {
              const maxBuy = state.maxBuyLamports(mint);
              const targetLamports = BigInt(p.addLamports);
              const buyAmt = targetLamports < maxBuy ? targetLamports : maxBuy;
              const fee = state.txFeeLamports();

              if (buyAmt >= BigInt(p.minBuyLamports) && state.freeCashLamports() >= buyAmt + fee) {
                orders.push({
                  side: 'buy',
                  mint,
                  quote_lamports: buyAmt,
                  max_slippage_bps: p.buySlippageBps,
                });
                book.buysSent++;
                book.lastBuyVq = vq;
                book.lastBuyVt = vt;
                book.lastBuySlot = slot;
              }
            }
          }
        }
      }

      // 5) PROBES
      let elapsedSec = 0;
      if (firstBlockTime !== null && latestBlockTime !== null) {
        elapsedSec = Math.max(0, latestBlockTime - firstBlockTime);
      }
      const due = Math.min(p.probeTarget, Math.floor(elapsedSec / 600) + 2);

      if (
        openProbes.size + doneProbes.size < due &&
        openProbes.size < 2 &&
        state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length <= 4 &&
        orders.length < maxOrders
      ) {
        // Find first mint traded in this batch that meets probe criteria
        let candidateMint: string | null = null;
        for (const ev of batch.events) {
          if (ev.event === 'TradeEvent' || ev.event === 'CreateEvent') {
            const m = ev.mint;
            const book = books.get(m);
            if (
              book &&
              book.buysSent === 0 &&
              !openProbes.has(m) &&
              !doneProbes.has(m) &&
              !held.has(m) &&
              !book.complete &&
              !book.done
            ) {
              const curve = state.curves.get(m);
              if (curve && !curve.complete) {
                const reserveSol = Number(curve.real_quote_reserves) / 1_000_000_000;
                if (reserveSol >= p.probeMinReserveSol && reserveSol <= p.probeMaxReserveSol) {
                  // check net SOL over last 20 slots from ticks
                  let netSol20 = 0n;
                  const cut20 = slot - 20;
                  for (const t of book.ticks) {
                    if (t.slot >= cut20) {
                      if (t.isBuy) netSol20 += t.sol;
                      else netSol20 -= t.sol;
                    }
                  }
                  const netSolNum = Number(netSol20) / 1_000_000_000;
                  if (netSolNum >= p.probeNetFloorSol) {
                    candidateMint = m;
                    break;
                  }
                }
              }
            }
          }
        }

        if (candidateMint) {
          const probeAmt = 10000000n; // 0.01 SOL
          const fee = state.txFeeLamports();
          if (state.freeCashLamports() >= probeAmt + fee) {
            orders.push({
              side: 'buy',
              mint: candidateMint,
              quote_lamports: probeAmt,
              max_slippage_bps: 10000,
            });
            openProbes.add(candidateMint);
            const book = books.get(candidateMint);
            if (book) book.buysSent++;
          }
        }
      }

      return orders;
    },
  };
}
