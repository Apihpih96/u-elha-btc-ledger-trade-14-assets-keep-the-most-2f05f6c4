// BTC Ledger Trading Bot v4
// Strategy: Multi-signal adaptive (trend + mean reversion)
// - Trend signal: EMA crossover (fast 5, slow 13)
// - Mean reversion: RSI-like (price vs 14-candle range)
// - Combine signals: trade in trend direction, size by conviction
// - Exit: trailing stop (1%) or trend reversal

const STEP_MS = 15 * 60_000;
const MIN_TRADE_PCT = 20;
const MAX_TRADE_PCT = 100;
const FAST_EMA_PERIOD = 5;
const SLOW_EMA_PERIOD = 13;
const RSI_PERIOD = 14;
const TRAILING_STOP_BPS = 100; // 1%
const HIGH_CONVICTION_PCT = 35;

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
  // EMA values
  fastEma: bigint | null;
  slowEma: bigint | null;
  // RSI components
  gains: bigint[];
  losses: bigint[];
  prevClose: bigint | null;
  // Position management
  entryPrice: bigint | null;
  highestClose: bigint | null;
  // Signal tracking
  prevFastEma: bigint | null;
  prevSlowEma: bigint | null;
}

const states = new Map<string, AssetState>();

// EMA multiplier: 2 / (period + 1)
const FAST_MULT_NUM = 2n;
const FAST_MULT_DEN = BigInt(FAST_EMA_PERIOD + 1);
const SLOW_MULT_NUM = 2n;
const SLOW_MULT_DEN = BigInt(SLOW_EMA_PERIOD + 1);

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

function updateOnFill(state: AssetState, candle: Candle): void {
  if (state.pending !== null && candle.t === state.pending.t + STEP_MS) {
    state.held = state.pending.side === 'buy';
    if (state.held) {
      state.entryPrice = candle.open;
      state.highestClose = candle.close;
    } else {
      state.entryPrice = null;
      state.highestClose = null;
    }
  }
  state.pending = null;
}

function updateEMA(state: AssetState, close: bigint): void {
  if (state.fastEma === null) {
    state.fastEma = close;
    state.slowEma = close;
  } else {
    state.prevFastEma = state.fastEma;
    state.prevSlowEma = state.slowEma;
    state.fastEma = (close * FAST_MULT_NUM + state.fastEma * (FAST_MULT_DEN - FAST_MULT_NUM)) / FAST_MULT_DEN;
    state.slowEma = (close * SLOW_MULT_NUM + state.slowEma * (SLOW_MULT_DEN - SLOW_MULT_NUM)) / SLOW_MULT_DEN;
  }
}

function updateRSI(state: AssetState, close: bigint): void {
  if (state.prevClose !== null) {
    const change = close - state.prevClose;
    if (change > 0n) {
      state.gains.push(change);
      state.losses.push(0n);
    } else {
      state.gains.push(0n);
      state.losses.push(-change);
    }
    if (state.gains.length > RSI_PERIOD) {
      state.gains.shift();
      state.losses.shift();
    }
  }
  state.prevClose = close;
}

function calculateRSI(state: AssetState): bigint | null {
  if (state.gains.length < RSI_PERIOD) return null;
  let avgGain = 0n;
  let avgLoss = 0n;
  for (const g of state.gains) avgGain += g;
  for (const l of state.losses) avgLoss += l;
  avgGain /= BigInt(RSI_PERIOD);
  avgLoss /= BigInt(RSI_PERIOD);
  if (avgLoss === 0n) return 10000n; // 100 * 100 (scaled)
  const rs = (avgGain * 10000n) / avgLoss;
  return (rs * 10000n) / (rs + 10000n); // RSI * 100
}

function updateTrailingStop(state: AssetState, candle: Candle): void {
  if (state.held && state.highestClose !== null) {
    if (candle.close > state.highestClose) {
      state.highestClose = candle.close;
    }
  }
}

function checkTrailingStop(state: AssetState, candle: Candle): boolean {
  if (!state.held || state.highestClose === null) return false;
  const stopLevel = (state.highestClose * (10000n - BigInt(TRAILING_STOP_BPS))) / 10000n;
  return candle.close < stopLevel;
}

function getTrendSignal(state: AssetState): 'bullish' | 'bearish' | 'neutral' {
  if (state.fastEma === null || state.slowEma === null || state.prevFastEma === null || state.prevSlowEma === null) {
    return 'neutral';
  }
  // Bullish: fast EMA crosses above slow EMA
  if (state.prevFastEma <= state.prevSlowEma && state.fastEma > state.slowEma) {
    return 'bullish';
  }
  // Bearish: fast EMA crosses below slow EMA
  if (state.prevFastEma >= state.prevSlowEma && state.fastEma < state.slowEma) {
    return 'bearish';
  }
  // Trend continuation
  if (state.fastEma > state.slowEma) return 'bullish';
  if (state.fastEma < state.slowEma) return 'bearish';
  return 'neutral';
}

function shouldExit(state: AssetState, candle: Candle): boolean {
  if (!state.held) return false;

  // Trailing stop
  if (checkTrailingStop(state, candle)) return true;

  // Trend reversal (EMA cross down)
  const trend = getTrendSignal(state);
  if (trend === 'bearish') return true;

  return false;
}

function shouldEnter(state: AssetState, candle: Candle): 'buy' | 'sell' | null {
  if (state.held) return null;

  const trend = getTrendSignal(state);
  const rsi = calculateRSI(state);

  // Only buy in bullish trend
  if (trend === 'bullish') {
    // Mean reversion filter: don't buy if RSI > 70 (overbought)
    if (rsi !== null && rsi > 7000n) return null;
    return 'buy';
  }

  return null;
}

function getPositionSize(state: AssetState, candle: Candle, side: 'buy' | 'sell'): number {
  const trend = getTrendSignal(state);
  const rsi = calculateRSI(state);

  // High conviction: strong trend + RSI not overbought
  if (side === 'buy' && trend === 'bullish') {
    const emaSpread = state.fastEma !== null && state.slowEma !== null
      ? ((state.fastEma - state.slowEma) * 10000n) / state.slowEma
      : 0n;
    if (emaSpread > 20n && (rsi === null || rsi < 6000n)) { // EMA spread > 0.2% and RSI < 60
      return HIGH_CONVICTION_PCT;
    }
  }
  return MIN_TRADE_PCT;
}

function decide(candle: Candle): object {
  let state = states.get(candle.asset);
  if (state === undefined) {
    state = {
      held: false,
      pending: null,
      fastEma: null,
      slowEma: null,
      gains: [],
      losses: [],
      prevClose: null,
      entryPrice: null,
      highestClose: null,
      prevFastEma: null,
      prevSlowEma: null,
    };
    states.set(candle.asset, state);
  }

  updateOnFill(state, candle);
  updateEMA(state, candle.close);
  updateRSI(state, candle.close);
  updateTrailingStop(state, candle);

  if (state.held) {
    if (shouldExit(state, candle)) {
      state.pending = { side: 'sell', t: candle.t };
      return { action: 'sell', pct: MAX_TRADE_PCT };
    }
    return HOLD;
  }

  const side = shouldEnter(state, candle);
  if (side === 'buy') {
    const pct = getPositionSize(state, candle, 'buy');
    state.pending = { side: 'buy', t: candle.t };
    return { action: 'buy', pct };
  }

  return HOLD;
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
  const candle = parseCandle(line);
  const decision = candle ? decide(candle) : HOLD;
  if (!process.stdout.write(`${JSON.stringify(decision)}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}