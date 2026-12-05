// BTC Ledger Trading Bot v3
// Strategy: Price channel breakout with trend filter
// - Track 20-candle high/low for each asset (Donchian channel)
// - Buy on breakout above 20-candle high with trend filter (price > 10-candle SMA)
// - Exit on trailing stop (1.5% from peak) or break below 10-candle low
// - Minimum position size (20%)

const STEP_MS = 15 * 60_000;
const MIN_TRADE_PCT = 20;
const MAX_TRADE_PCT = 100;
const CHANNEL_PERIOD = 20; // Donchian channel period
const TREND_PERIOD = 10; // Trend filter period
const TRAILING_STOP_BPS = 150; // 1.5% trailing stop
const HIGH_CONVICTION_PCT = 30;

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
  // Price history for channel calculation
  closes: bigint[];
  highs: bigint[];
  lows: bigint[];
  // Position management
  entryPrice: bigint | null;
  highestClose: bigint | null;
}

const states = new Map<string, AssetState>();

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

function updateHistory(state: AssetState, candle: Candle): void {
  state.closes.push(candle.close);
  state.highs.push(candle.high);
  state.lows.push(candle.low);
  // Keep only needed history
  const maxLen = Math.max(CHANNEL_PERIOD, TREND_PERIOD) + 5;
  if (state.closes.length > maxLen) {
    state.closes.shift();
    state.highs.shift();
    state.lows.shift();
  }
}

function calculateSMA(values: bigint[], period: number): bigint | null {
  if (values.length < period) return null;
  const slice = values.slice(-period);
  let sum = 0n;
  for (const v of slice) sum += v;
  return sum / BigInt(period);
}

function getChannelHigh(state: AssetState): bigint | null {
  if (state.highs.length < CHANNEL_PERIOD) return null;
  const slice = state.highs.slice(-CHANNEL_PERIOD);
  let max = 0n;
  for (const v of slice) if (v > max) max = v;
  return max;
}

function getChannelLow(state: AssetState): bigint | null {
  if (state.lows.length < CHANNEL_PERIOD) return null;
  const slice = state.lows.slice(-CHANNEL_PERIOD);
  let min = slice[0];
  for (const v of slice) if (v < min) min = v;
  return min;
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

function shouldExit(state: AssetState, candle: Candle): boolean {
  if (!state.held) return false;

  // Trailing stop
  if (checkTrailingStop(state, candle)) {
    return true;
  }

  // Break below 10-candle low (trend reversal)
  const channelLow = getChannelLow(state);
  if (channelLow !== null && candle.close < channelLow) {
    return true;
  }

  return false;
}

function shouldEnter(state: AssetState, candle: Candle): 'buy' | 'sell' | null {
  if (state.held) return null;

  const channelHigh = getChannelHigh(state);
  const sma = calculateSMA(state.closes, TREND_PERIOD);

  if (channelHigh !== null && sma !== null) {
    // Breakout above 20-candle high AND price above 10-candle SMA (uptrend)
    if (candle.close > channelHigh && candle.close > sma) {
      return 'buy';
    }
  }

  return null;
}

function getPositionSize(state: AssetState, candle: Candle, side: 'buy' | 'sell'): number {
  // High conviction: strong breakout (close significantly above channel high)
  const channelHigh = getChannelHigh(state);
  if (side === 'buy' && channelHigh !== null) {
    const breakoutPct = ((candle.close - channelHigh) * 10000n) / channelHigh;
    if (breakoutPct > 50n) { // > 0.5% breakout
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
      closes: [],
      highs: [],
      lows: [],
      entryPrice: null,
      highestClose: null,
    };
    states.set(candle.asset, state);
  }

  updateOnFill(state, candle);
  updateHistory(state, candle);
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