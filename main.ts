// BTC Ledger Trading Bot
// Strategy: Trend following with EMA crossover confirmation, minimum position size, capital preservation
// Defaults to HOLD in BTC, only trades on confirmed momentum signals

const STEP_MS = 15 * 60_000;
const MIN_TRADE_PCT = 20;
const MAX_TRADE_PCT = 100;
const HOLD = { action: 'hold' } as const;
const FEE_BPS = 30; // 0.3% fee

// EMA periods: short for signal, long for trend confirmation
// Slightly shorter for more responsiveness while keeping noise filtering
const EMA_SHORT_PERIOD = 3;   // ~45 minutes
const EMA_LONG_PERIOD = 10;   // ~2.5 hours

interface AssetState {
  closes: bigint[];           // Recent close prices
  emaShort: bigint | null;    // Short EMA
  emaLong: bigint | null;     // Long EMA
  held: boolean;              // Whether we currently hold this asset
  pending: { side: 'buy' | 'sell'; t: number } | null;
  entryPrice: bigint | null;  // Price we bought at (for stop loss)
  consecutiveLosses: number;  // Track consecutive losing trades
  peakSinceEntry: bigint | null; // For trailing stop
}

const states = new Map<string, AssetState>();

// EMA multiplier = 2 / (period + 1)
const emaMultiplier = (period: number): { num: bigint; den: bigint } => ({
  num: 2n,
  den: BigInt(period + 1),
});

function updateEMA(current: bigint | null, newValue: bigint, period: number): bigint {
  if (current === null) return newValue;
  const { num, den } = emaMultiplier(period);
  // EMA = current * (1 - k) + newValue * k
  // = (current * (den - num) + newValue * num) / den
  return (current * (den - num) + newValue * num) / den;
}

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; high?: unknown; low?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;

  const { asset, t, open, high, low, close } = c;
  if (typeof asset !== 'string' || !Number.isSafeInteger(t) ||
      typeof open !== 'string' || typeof high !== 'string' ||
      typeof low !== 'string' || typeof close !== 'string') {
    return HOLD;
  }

  // Validate price strings are valid integers
  if (!/^[0-9]{1,20}$/.test(open) || !/^[0-9]{1,20}$/.test(high) ||
      !/^[0-9]{1,20}$/.test(low) || !/^[0-9]{1,20}$/.test(close)) {
    return HOLD;
  }

  let state = states.get(asset);
  if (state === undefined) {
    state = {
      closes: [],
      emaShort: null,
      emaLong: null,
      held: false,
      pending: null,
      entryPrice: null,
      consecutiveLosses: 0,
      peakSinceEntry: null,
    };
    states.set(asset, state);
  }

  // Check if previous order filled (next step's candle for same asset)
  if (state.pending !== null && t === state.pending.t + STEP_MS) {
    const wasBuy = state.pending.side === 'buy';
    state.held = wasBuy;
    if (wasBuy) {
      state.entryPrice = BigInt(open); // Filled at this candle's open
      state.peakSinceEntry = BigInt(open);
    } else {
      state.entryPrice = null;
      state.peakSinceEntry = null;
    }
    state.pending = null;
  } else if (state.pending !== null && t > state.pending.t + STEP_MS) {
    // Missed a candle for this asset - order rejected (no_candle)
    state.pending = null;
  }

  const closePrice = BigInt(close);
  const openPrice = BigInt(open);

  // Update price history and EMAs
  state.closes.push(closePrice);
  if (state.closes.length > EMA_LONG_PERIOD * 2) {
    state.closes.shift();
  }

  state.emaShort = updateEMA(state.emaShort, closePrice, EMA_SHORT_PERIOD);
  state.emaLong = updateEMA(state.emaLong, closePrice, EMA_LONG_PERIOD);

  // Need enough data for reliable EMAs
  if (state.closes.length < EMA_LONG_PERIOD) {
    return HOLD;
  }

  // Trend signals
  const shortAboveLong = state.emaShort! > state.emaLong!;
  const shortBelowLong = state.emaShort! < state.emaLong!;

  // Price momentum: current close vs open (single candle direction)
  const candleUp = closePrice > openPrice;
  const candleDown = closePrice < openPrice;

  // Update trailing peak if holding
  if (state.held && state.peakSinceEntry !== null && closePrice > state.peakSinceEntry) {
    state.peakSinceEntry = closePrice;
  }

  // Trailing stop: if holding and price dropped 2.5% from peak (covers fee + buffer)
  const trailingStopTriggered = state.held && state.peakSinceEntry !== null &&
    closePrice * 10000n < state.peakSinceEntry * 9750n;

  // Take profit: if holding and price rose 4% from entry
  const takeProfitTriggered = state.held && state.entryPrice !== null &&
    closePrice > state.entryPrice * 10400n / 10000n;

  // Decision logic
  if (state.held) {
    // Exit conditions: trend reversal, trailing stop, or take profit
    if (shortBelowLong || trailingStopTriggered || takeProfitTriggered) {
      state.pending = { side: 'sell', t: t as number };
      const profitableExit = takeProfitTriggered || (state.entryPrice !== null && closePrice > state.entryPrice);
      if (trailingStopTriggered) state.consecutiveLosses++;
      else if (profitableExit) state.consecutiveLosses = 0;
      return { action: 'sell', pct: MAX_TRADE_PCT }; // Sell entire position
    }
    return HOLD;
  } else {
    // Entry conditions: trend confirmation + candle confirmation
    // Require: short EMA above long EMA (uptrend) AND current candle closed up
    // Also allow pullback entry: in uptrend, candle down but close still above long EMA
    const pullbackEntry = shortAboveLong && candleDown && closePrice > state.emaLong!;
    const trendEntry = shortAboveLong && candleUp;

    if ((trendEntry || pullbackEntry) && state.consecutiveLosses < 3) {
      state.pending = { side: 'buy', t: t as number };
      return { action: 'buy', pct: MIN_TRADE_PCT }; // Minimum position size
    }
    return HOLD;
  }
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  const decision = decide(line);
  if (!process.stdout.write(`${JSON.stringify(decision)}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
