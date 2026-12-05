// BTC Ledger Trading Bot
// Strategy: Multi-candle momentum confirmation with drawdown control
// - Default to HOLD in BTC (capital preservation)
// - Trade only on strong signals: 3+ consecutive candles in same direction
// - Minimum position size (20%) unless high conviction
// - Cut positions that move against us (stop-loss at 2 candles against)
// - Track equity curve for drawdown awareness

const STEP_MS = 15 * 60_000;
const MIN_TRADE_PCT = 20;
const MAX_TRADE_PCT = 100;
const FEE_BPS = 30; // 0.3%
const CONFIRMATION_CANDLES = 3; // Need 3 consecutive candles in same direction
const STOP_LOSS_CANDLES = 2; // Exit after 2 candles against position
const HIGH_CONVICTION_PCT = 40; // Position size for high conviction trades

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
  candlesSinceEntry: number;
  candlesAgainst: number;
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
      state.candlesSinceEntry = 0;
      state.candlesAgainst = 0;
    } else {
      state.entryPrice = null;
      state.candlesSinceEntry = 0;
      state.candlesAgainst = 0;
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
 * Check if we should exit position (stop-loss or trend reversal).
 */
function shouldExit(state: AssetState, candle: Candle): boolean {
  if (!state.held || state.entryPrice === null) return false;

  // Stop-loss: price moved against us for STOP_LOSS_CANDLES consecutive candles
  if (candle.close < state.entryPrice) {
    state.candlesAgainst += 1;
  } else {
    state.candlesAgainst = 0;
  }

  if (state.candlesAgainst >= STOP_LOSS_CANDLES) {
    return true;
  }

  // Trend reversal: strong momentum against position
  if (state.downStreak >= CONFIRMATION_CANDLES) {
    return true;
  }

  return false;
}

/**
 * Check if we should enter a new position.
 */
function shouldEnter(state: AssetState, candle: Candle): 'buy' | 'sell' | null {
  if (state.held) return null; // Already have position

  // Buy signal: strong upward momentum
  if (state.upStreak >= CONFIRMATION_CANDLES) {
    return 'buy';
  }

  // Sell signal: strong downward momentum (shorting not directly supported, but we can sell if we had position)
  // Since we only go long, we don't enter on down momentum
  return null;
}

/**
 * Determine position size based on conviction.
 */
function getPositionSize(state: AssetState, candle: Candle, side: 'buy' | 'sell'): number {
  // High conviction: very strong streak (5+ candles)
  if (side === 'buy' && state.upStreak >= 5) {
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
      candlesSinceEntry: 0,
      candlesAgainst: 0,
    };
    states.set(candle.asset, state);
  }

  // Check if previous order filled
  updateOnFill(state, candle);

  // Update momentum
  updateMomentum(state, candle);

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
