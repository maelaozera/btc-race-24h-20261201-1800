// Dip Hunter: a two-tier dip-buying bot for cbBTC/USDC 1-minute bars.
//
// It trades the agent-fun/bars-replay/v1 line protocol (newline-delimited JSON
// on stdin/stdout): hello once, then one batch per minute, then done. It
// answers every batch with exactly one reply echoing its seq. All decisions
// use only the bars the harness has sent; no clock, no network, no randomness,
// so two runs on the same data give the same orders.
//
// Strategy (long only, one position, full-size entries of all cash):
//   Tier 1 — dip-buy in an uptrend: when the close sits at least DIP1 bps
//   below the highest high of the last HIGH_WIN bars and the close is above
//   the SMA of the last TREND_WIN closes, buy. Exit at TP1 bps above the fill,
//   at SL1 bps below it, on a trailing stop TRAIL bps under the running peak
//   once the trade is TRAIL_ARM bps in profit, or after HOLD1 bars.
//   Tier 2 — crash catcher: when the close sits at least DIP2 bps below the
//   highest high of the last HIGH_WIN bars, buy whatever the trend says.
//   Exit at TP2 bps above the fill, at SL2 bps below it, on the same trailing
//   stop, or after HOLD2 bars.
//   After any sell, wait COOLDOWN bars before a new entry, and never open a
//   position in the last NO_ENTRY_TAIL bars of the window (there is no time
//   left for a target to pay for its round trip).
// Orders fill at the next bar's open and pay 4 bps fee, 2 bps slippage and
// the pool's own price impact, so every order caps its slippage at
// MAX_SLIP bps from the close it was decided on; a fill past the cap is
// rejected and the signal is simply retried on the next bar.

import { createInterface } from "node:readline";

const SYMBOL = "CBBTC";
const BPS = 10000n;

// Tier 1: buy a 65 bps dip in an uptrend; bank +350, cut at -80.
const DIP1 = 65n;
const TP1 = 350n;
const SL1 = 80n;
const HOLD1 = 1440;
// Tier 2: buy a 275 bps crash; bank +400, cut at -250.
const DIP2 = 275n;
const TP2 = 400n;
const SL2 = 250n;
const HOLD2 = 480;
// Shared: dip measured against the highest high of the last 61 bars;
// uptrend means the close is above the 240-bar simple moving average.
const HIGH_WIN = 61;
const TREND_WIN = 240;
// Trailing stop: once +150 bps in profit, exit 120 bps under the peak.
const TRAIL_ARM = 150n;
const TRAIL = 120n;
// Behaviour around exits and the end of the window.
const COOLDOWN = 10;
const NO_ENTRY_AFTER_SEQ = 1379;
const MAX_SLIP = 150;

interface Bar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}

interface Fill {
  client_id: string;
  symbol: string;
  side: string;
  status: string;
  reason: string | null;
  decided_bar: number;
  fill_bar: number;
  price: string;
  qty: string;
  notional_quote_units: string;
  fee_quote_units: string;
}

interface Position {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}

interface Account {
  cash_quote_units: string;
  positions: Position[];
  equity_quote_units: string;
}

interface Batch {
  type: string;
  seq: number;
  t: number;
  bars: Bar[];
  fills: Fill[];
  account: Account;
}

// Bar history, oldest first, as bigints so every comparison is exact.
const closes: bigint[] = [];
const highs: bigint[] = [];

// Account state, refreshed from every batch.
let cash = 0n;
let heldQty = 0n;

// Open-trade state, set from the fills the harness reports.
let entryPrice: bigint | null = null;
let entrySeq = -1;
let peakPrice: bigint | null = null;
let entryTier = 0;
let coolUntilSeq = -1;

// Warm-up batches (hello.warmup_bars) carry bars before the scored window;
// no order decided on one may trade.
let warmupBars = 0;

/** Sum of the last `n` closes, or null before `n` bars exist. */
function sumLast(values: bigint[], n: number): bigint | null {
  if (values.length < n) return null;
  let sum = 0n;
  for (let i = values.length - n; i < values.length; i++) sum += values[i]!;
  return sum;
}

/** Highest high of the last HIGH_WIN bars (fewer while history is short). */
function highOfWindow(): bigint | null {
  if (highs.length === 0) return null;
  const from = Math.max(0, highs.length - HIGH_WIN);
  let best = highs[from]!;
  for (let i = from + 1; i < highs.length; i++) {
    if (highs[i]! > best) best = highs[i]!;
  }
  return best;
}

/** The close of the latest bar, or null before the first bar. */
function latestClose(): bigint | null {
  return closes.length === 0 ? null : closes[closes.length - 1]!;
}

/**
 * Fold a batch's fills into the open-trade state. A buy fill opens the
 * trade at its fill price (the price the replay actually paid); a sell
 * fill closes it and starts the re-entry cooldown. A rejected order leaves
 * the state alone, so the next bar simply retries the signal.
 */
function applyFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.symbol !== SYMBOL || fill.status !== "filled") continue;
    if (fill.side === "buy") {
      entryPrice = BigInt(fill.price);
      entrySeq = batch.seq;
      peakPrice = entryPrice;
      entryTier = fill.client_id.startsWith("buy2-") ? 2 : 1;
    } else if (fill.side === "sell") {
      entryPrice = null;
      entrySeq = -1;
      peakPrice = null;
      entryTier = 0;
      coolUntilSeq = batch.seq + COOLDOWN;
    }
  }
}

/** Refresh cash and the held quantity from the batch's account. */
function applyAccount(batch: Batch): void {
  cash = BigInt(batch.account.cash_quote_units);
  heldQty = 0n;
  for (const p of batch.account.positions) {
    if (p.symbol === SYMBOL) heldQty = BigInt(p.qty);
  }
}

interface Order {
  side: string;
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

/**
 * Decide the orders for one batch. The batch's bar is already in the
 * history and its fills already applied, so `cash`, `heldQty` and the
 * open-trade state describe the moment the orders will be decided on.
 * Orders decided here fill at the next bar's open.
 */
function decide(batch: Batch): Order[] {
  if (batch.seq < warmupBars) return [];
  const close = latestClose();
  if (close === null) return [];

  if (heldQty > 0n && entryPrice !== null) {
    if (peakPrice !== null && close > peakPrice) peakPrice = close;
    const tp = entryTier === 2 ? TP2 : TP1;
    const sl = entryTier === 2 ? SL2 : SL1;
    const hold = entryTier === 2 ? HOLD2 : HOLD1;
    const moveBps = (close * BPS) / entryPrice - BPS;
    const heldBars = batch.seq - entrySeq;
    let exit = false;
    if (moveBps >= tp) exit = true;
    if (moveBps <= -sl) exit = true;
    if (heldBars >= hold) exit = true;
    if (peakPrice !== null && moveBps >= TRAIL_ARM) {
      const fromPeakBps = (close * BPS) / peakPrice - BPS;
      if (fromPeakBps <= -TRAIL) exit = true;
    }
    if (exit) {
      return [
        {
          side: "sell",
          client_id: `sell-${batch.seq}`,
          symbol: SYMBOL,
          qty: heldQty.toString(),
          max_slippage_bps: MAX_SLIP,
        },
      ];
    }
    return [];
  }

  if (heldQty > 0n || entryPrice !== null) return [];
  if (batch.seq < coolUntilSeq) return [];
  if (batch.seq >= NO_ENTRY_AFTER_SEQ) return [];

  const high = highOfWindow();
  if (high === null) return [];
  const dipBps = ((high - close) * BPS) / close;
  if (dipBps >= DIP2) {
    return [
      {
        side: "buy",
        client_id: `buy2-${batch.seq}`,
        symbol: SYMBOL,
        notional_quote_units: cash.toString(),
        max_slippage_bps: MAX_SLIP,
      },
    ];
  }
  if (dipBps >= DIP1) {
    const trendSum = sumLast(closes, TREND_WIN);
    if (trendSum !== null && close * BigInt(TREND_WIN) > trendSum) {
      return [
        {
          side: "buy",
          client_id: `buy1-${batch.seq}`,
          symbol: SYMBOL,
          notional_quote_units: cash.toString(),
          max_slippage_bps: MAX_SLIP,
        },
      ];
    }
  }
  return [];
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === "") continue;
    const msg = JSON.parse(line) as {
      type: string;
      seq?: number;
      bars?: Bar[];
      fills?: Fill[];
      account?: Account;
      warmup_bars?: number;
    };
    if (msg.type === "hello") {
      if (typeof msg.warmup_bars === "number") warmupBars = msg.warmup_bars;
      continue;
    }
    if (msg.type === "done") {
      lines.close();
      process.stdin.destroy();
      return;
    }
    if (msg.type !== "batch") throw new Error(`unknown message type ${msg.type}`);
    const batch = msg as unknown as Batch;
    for (const bar of batch.bars) {
      if (bar.symbol !== SYMBOL) continue;
      closes.push(BigInt(bar.c));
      highs.push(BigInt(bar.h));
    }
    applyFills(batch);
    applyAccount(batch);
    const orders = decide(batch);
    process.stdout.write(JSON.stringify({ type: "reply", seq: batch.seq, orders }) + "\n");
  }
  throw new Error("input ended before done");
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
