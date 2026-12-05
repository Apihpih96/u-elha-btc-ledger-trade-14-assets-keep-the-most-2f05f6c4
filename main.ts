// BTC Ledger Trading Bot
// Strategy: Trend-following with multi-candle confirmation, capital preservation,
// and strict risk management. Defaults to HOLD in BTC, trades only on strong
// confirmed trends, uses minimum 20% position size, cuts positions moving against us.

// Protocol (agent-fun/btc-ledger/v1):
// - In: one closed 15-min candle per line, quoted in BTC, keys in order, no spaces:
//     {"asset":"ETH","t":<ms>,"open":"...","high":"...","low":"...","close":"...","volume":"0"}
// - Out: exactly one decision per input line for that asset:
//     {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
//   N = whole number 20-100. Any other answer counts as hold.
// - Read until EOF, then exit. One line out per line in, lockstep.

const STEP_MS = 15 * 60_000;
const MIN_PCT = 20;
const MAX_PCT = 100;
const FEE_BPS = 30; // 0.3%

// Trend confirmation: require N consecutive candles in same direction
const TREND_CONFIRMATION_CANDLES = 3;
// Minimum trend strength: close/open ratio must exceed this threshold
const MIN_TREND_STRENGTH_BPS = 50; // 0.5% per candle average
// Stop loss: exit if position drops this much from entry (in bps)
const STOP_LOSS_BPS = 200; // 2%
// Take profit: consider reducing if position gains this much (in bps)
const TAKE_PROFIT_BPS = 500; // 5%
// Maximum candles to hold a position without favorable movement
const MAX_HOLD_CANDLES = 12; // 3 hours

interface Candle {
  asset: string;
  t: number;
  open: bigint;
  high: bigint;
  low: bigint;
  close: bigint;
}

interface AssetState {
  // Position tracking
  held: boolean;
  positionSizePct: number; // % of total holdings at entry
  entryClose: bigint; // close price when position opened
  entryStep: number; // step index when position opened
  candlesHeld: number;
  // Pending order tracking (fills at next candle's open)
  pending: { side: 'buy' | 'sell'; t: number; pct: number } | null;
  // Trend tracking
  trendUpCount: number;
  trendDownCount: number;
  lastClose: bigint;
  lastOpen: bigint;
}

const states = new Map<string, AssetState>();
let stepIndex = 0;
let lastStepTime: number | null = null;

/** Parse a line into a Candle, or return null if invalid. */
function parseCandle(line: string): Candle | null {
  let c: { asset?: unknown; t?: unknown; open?: unknown; high?: unknown; low?: unknown; close?: unknown; volume?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return null;
  }
  if (c === null || typeof c !== 'object') return null;
  const { asset, t, open, high, low, close, volume } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof high !== 'string' ||
    typeof low !== 'string' ||
    typeof close !== 'string' ||
    typeof volume !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(high) ||
    !/^[0-9]{1,20}$/.test(low) ||
    !/^[0-9]{1,20}$/.test(close) ||
    volume !== '0'
  ) {
    return null;
  }
  return {
    asset,
    t: t as number,
    open: BigInt(open),
    high: BigInt(high),
    low: BigInt(low),
    close: BigInt(close),
  };
}

/** Get or create asset state. */
function getState(asset: string): AssetState {
  let s = states.get(asset);
  if (!s) {
    s = {
      held: false,
      positionSizePct: 0,
      entryClose: 0n,
      entryStep: -1,
      candlesHeld: 0,
      pending: null,
      trendUpCount: 0,
      trendDownCount: 0,
      lastClose: 0n,
      lastOpen: 0n,
    };
    states.set(asset, s);
  }
  return s;
}

/** Check if this candle is the immediate next step for a pending order. */
function isNextStep(state: AssetState, t: number): boolean {
  return state.pending !== null && t === state.pending.t + STEP_MS;
}

/** Update trend counters based on candle direction. */
function updateTrend(state: AssetState, open: bigint, close: bigint): void {
  if (close > open) {
    state.trendUpCount += 1;
    state.trendDownCount = 0;
  } else if (close < open) {
    state.trendDownCount += 1;
    state.trendUpCount = 0;
  } else {
    // Doji - reset both
    state.trendUpCount = 0;
    state.trendDownCount = 0;
  }
}

/** Calculate trend strength in bps (basis points) over confirmation window. */
function trendStrength(open: bigint, close: bigint): number {
  if (open === 0n) return 0;
  // Return bps: (close - open) / open * 10000
  const diff = close > open ? close - open : open - close;
  return Number((diff * 10000n) / open);
}

/** Decide action for a candle. */
function decide(candle: Candle): { action: 'hold' | 'buy' | 'sell'; pct?: number } {
  const state = getState(candle.asset);
  const { asset, t, open, high, low, close } = candle;

  // Handle pending order fill detection
  if (isNextStep(state, t)) {
    state.held = state.pending!.side === 'buy';
    if (state.held) {
      state.positionSizePct = state.pending!.pct;
      state.entryClose = close; // This candle's close is the fill price reference
      state.entryStep = stepIndex;
      state.candlesHeld = 0;
    } else {
      state.positionSizePct = 0;
      state.entryClose = 0n;
      state.entryStep = -1;
      state.candlesHeld = 0;
    }
    state.pending = null;
  }

  // Update trend tracking
  updateTrend(state, open, close);

  // If we hold a position, manage it
  if (state.held) {
    state.candlesHeld += 1;

    // Check stop loss: current close vs entry close
    const drawdownBps = trendStrength(state.entryClose, close); // positive if close < entryClose
    if (close < state.entryClose && drawdownBps >= STOP_LOSS_BPS) {
      // Stop loss triggered - sell entire position
      state.pending = { side: 'sell', t, pct: MAX_PCT };
      state.held = false; // Will be confirmed on next step
      return { action: 'sell', pct: MAX_PCT };
    }

    // Check take profit: consider taking partial profits
    const profitBps = trendStrength(state.entryClose, close); // positive if close > entryClose
    if (close > state.entryClose && profitBps >= TAKE_PROFIT_BPS && state.candlesHeld >= 3) {
      // Take profit - sell 50% of position (but at least MIN_PCT of holdings)
      const sellPct = Math.max(MIN_PCT, Math.floor(state.positionSizePct / 2));
      state.pending = { side: 'sell', t, pct: sellPct };
      state.positionSizePct -= sellPct;
      if (state.positionSizePct < MIN_PCT) {
        state.held = false;
        state.positionSizePct = 0;
      }
      return { action: 'sell', pct: sellPct };
    }

    // Time-based exit: if held too long without significant profit
    if (state.candlesHeld >= MAX_HOLD_CANDLES && profitBps < MIN_TREND_STRENGTH_BPS * 2) {
      state.pending = { side: 'sell', t, pct: MAX_PCT };
      state.held = false;
      state.positionSizePct = 0;
      return { action: 'sell', pct: MAX_PCT };
    }

    // Trend reversal: if trend turns against us strongly
    if (state.trendDownCount >= TREND_CONFIRMATION_CANDLES && close < state.entryClose) {
      state.pending = { side: 'sell', t, pct: MAX_PCT };
      state.held = false;
      state.positionSizePct = 0;
      return { action: 'sell', pct: MAX_PCT };
    }

    // Hold the position
    state.lastOpen = open;
    state.lastClose = close;
    return { action: 'hold' };
  }

  // No position - look for entry signals
  // Require confirmed uptrend: N consecutive up candles with sufficient strength
  if (state.trendUpCount >= TREND_CONFIRMATION_CANDLES) {
    const avgStrengthBps = trendStrength(state.lastOpen, close);
    if (avgStrengthBps >= MIN_TREND_STRENGTH_BPS) {
      // Strong confirmed uptrend - enter with minimum position size
      state.pending = { side: 'buy', t, pct: MIN_PCT };
      return { action: 'buy', pct: MIN_PCT };
    }
  }

  // Also check for very strong single candle (breakout)
  const singleStrength = trendStrength(open, close);
  if (singleStrength >= MIN_TREND_STRENGTH_BPS * 4 && close > open) {
    // Very strong breakout candle - enter with minimum position size
    state.pending = { side: 'buy', t, pct: MIN_PCT };
    return { action: 'buy', pct: MIN_PCT };
  }

  // Default: hold (stay in BTC)
  state.lastOpen = open;
  state.lastClose = close;
  return { action: 'hold' };
}

/** Read stdin line by line (split on \n only). */
async function* stdinLines(): AsyncGenerator<string> {
  let rest = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

/** Main loop. */
async function main(): Promise<void> {
  for await (const line of stdinLines()) {
    const candle = parseCandle(line);
    let decision: { action: 'hold' | 'buy' | 'sell'; pct?: number };
    if (candle) {
      // Track step index: increment when we see ETH (first asset of each step)
      if (candle.asset === 'ETH' && lastStepTime !== null && candle.t === lastStepTime + STEP_MS) {
        stepIndex++;
      } else if (candle.asset === 'ETH' && lastStepTime === null) {
        stepIndex = 0;
      }
      lastStepTime = candle.t;
      decision = decide(candle);
    } else {
      decision = { action: 'hold' };
    }

    // Output decision
    const out = decision.pct !== undefined
      ? `{"action":"${decision.action}","pct":${decision.pct}}\n`
      : '{"action":"hold"}\n';
    if (!process.stdout.write(out)) {
      await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});