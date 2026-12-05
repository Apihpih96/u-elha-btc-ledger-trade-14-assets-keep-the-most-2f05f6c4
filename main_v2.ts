// BTC Ledger Trading Bot v2
// Strategy: Faster momentum confirmation with trailing stop
// - Enter on 2 consecutive up candles (faster entry)
// - Exit on trend reversal (2 down candles) OR trailing stop (1% from peak)
// - Minimum position size (20%)
// - Track highest close since entry for trailing stop

const STEP_MS = 15 * 60_000;
const MIN_TRADE_PCT = 20;
const MAX_TRADE_PCT = 100;
const FEE_BPS = 30; // 0.3%
const CONFIRMATION_CANDLES = 2; // Enter on 2 consecutive up candles
const REVERSAL_CANDLES = 2; // Exit on 2 consecutive down candles
const TRAILING_STOP_PCT = 100; // 1% trailing stop (in basis points: 100 = 1%)
const HIGH_CONVICTION_PCT = 30; // Position size for high conviction trades

const HOLD = { action: 'hold' } as const;

interface Candle {
  asset: string;
  t: number;
  open: bigint;
  high: bigint;
  low: bigint;
  close: bigint;
}

interface AssetState {
  held: boolean;
  pending: { side: 'buy' | 'sell'; t: number } | null;
  // Momentum tracking
  upStreak: number;
  downStreak: number;
  // Position management
  entryPrice: bigint | null;
  highestClose: bigint | null; // For trailing stop
  candlesSinceEntry: number;
}

const states = new Map<string, AssetState>();

/**
 * Parse a candle line from stdin.
 */
function parseCandle(line: string): Candle | null {
  let c: unknown;
  try {
    c = JSON.parse(line);
  } catch {
    return null;
  }
  if (c === null || typeof c !== 'object') return null;
  const { asset, t, open, high, low, close, volume } = c as Record<string, unknown>;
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

/**
 * Update asset state based on filled order.
 */
function updateOnFill(state: AssetState, candle: Candle): void {
  if (state.pending !== null && candle.t === state.pending.t + STEP_MS) {
    state.held = state.pending.side === 'buy';
    if (state.held) {
      state.entryPrice = candle.open;
      state.highestClose = candle.close;
      state.candlesSinceEntry = 0;
    } else {
      state.entryPrice = null;
      state.highestClose = null;
      state.candlesSinceEntry = 0;
    }
  }
  state.pending = null;
}

/**
 * Update momentum streaks.
 */
function updateMomentum(state: AssetState, candle: Candle): void {
  if (candle.close > candle.open) {
    state.upStreak += 1;
    state.downStreak = 0;
  } else if (candle.close < candle.open) {
    state.downStreak += 1;
    state.upStreak = 0;
  }
  // If doji (close == open), streaks unchanged
}

/**
 * Update trailing stop.
 */
function updateTrailingStop(state: AssetState, candle: Candle): void {
  if (state.held && state.highestClose !== null) {
    if (candle.close > state.highestClose) {
      state.highestClose = candle.close;
    }
  }
}

/**
 * Check if trailing stop is hit.
 */
function checkTrailingStop(state: AssetState, candle: Candle): boolean {
  if (!state.held || state.highestClose === null) return false;
  // Trailing stop: exit if close drops TRAILING_STOP_PCT basis points from highest close
  // i.e., close < highestClose * (10000 - TRAILING_STOP_PCT) / 10000
  const stopLevel = (state.highestClose * (10000n - BigInt(TRAILING_STOP_PCT))) / 10000n;
  return candle.close < stopLevel;
}

/**
 * Check if we should exit position.
 */
function shouldExit(state: AssetState, candle: Candle): boolean {
  if (!state.held) return false;

  // Trend reversal: strong momentum against position
  if (state.downStreak >= REVERSAL_CANDLES) {
    return true;
  }

  // Trailing stop hit
  if (checkTrailingStop(state, candle)) {
    return true;
  }

  return false;
}

/**
 * Check if we should enter a new position.
 */
function shouldEnter(state: AssetState, candle: Candle): 'buy' | 'sell' | null {
  if (state.held) return null; // Already have position

  // Buy signal: upward momentum
  if (state.upStreak >= CONFIRMATION_CANDLES) {
    return 'buy';
  }

  return null;
}

/**
 * Determine position size based on conviction.
 */
function getPositionSize(state: AssetState, candle: Candle, side: 'buy' | 'sell'): number {
  // High conviction: strong streak (4+ candles)
  if (side === 'buy' && state.upStreak >= 4) {
    return HIGH_CONVICTION_PCT;
  }
  // Default to minimum trade size for capital preservation
  return MIN_TRADE_PCT;
}

/**
 * Make a trading decision for one candle.
 */
function decide(candle: Candle): object {
  let state = states.get(candle.asset);
  if (state === undefined) {
    state = {
      held: false,
      pending: null,
      upStreak: 0,
      downStreak: 0,
      entryPrice: null,
      highestClose: null,
      candlesSinceEntry: 0,
    };
    states.set(candle.asset, state);
  }

  // Check if previous order filled
  updateOnFill(state, candle);

  // Update momentum
  updateMomentum(state, candle);

  // Update trailing stop
  updateTrailingStop(state, candle);

  // If holding, check for exit
  if (state.held) {
    if (shouldExit(state, candle)) {
      state.pending = { side: 'sell', t: candle.t };
      return { action: 'sell', pct: MAX_TRADE_PCT }; // Sell 100% to close position
    }
    state.candlesSinceEntry += 1;
    return HOLD;
  }

  // Not holding, check for entry
  const side = shouldEnter(state, candle);
  if (side === 'buy') {
    const pct = getPositionSize(state, candle, 'buy');
    state.pending = { side: 'buy', t: candle.t };
    return { action: 'buy', pct };
  }

  return HOLD;
}

/**
 * Read lines from stdin, split on "\n" alone.
 */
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
  const candle = parseCandle(line);
  const decision = candle ? decide(candle) : HOLD;
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decision)}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}