// BTC Ledger Trading Bot - v7: Refined trend-following with tighter risk controls
// Based on v1 but with tighter stops, faster exits, and single-position constraint

const STEP_MS = 15 * 60_000;
const MIN_PCT = 20;
const MAX_PCT = 100;
const FEE_BPS = 30;

const TREND_CONFIRMATION_CANDLES = 3;
const MIN_TREND_STRENGTH_BPS = 40;
const STOP_LOSS_BPS = 100; // 1% on position = 0.2% equity
const TAKE_PROFIT_BPS = 200; // 2% on position = 0.4% equity
const MAX_HOLD_CANDLES = 8; // 2 hours max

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
  positionSizePct: number;
  entryClose: bigint;
  entryStep: number;
  candlesHeld: number;
  pending: { side: 'buy' | 'sell'; t: number; pct: number } | null;
  trendUpCount: number;
  trendDownCount: number;
  lastOpen: bigint;
  lastClose: bigint;
}

const states = new Map<string, AssetState>();
let stepIndex = 0;
let lastStepTime: number | null = null;

function parseCandle(line: string): Candle | null {
  let c: { asset?: unknown; t?: unknown; open?: unknown; high?: unknown; low?: unknown; close?: unknown; volume?: unknown };
  try { c = JSON.parse(line); } catch { return null; }
  if (c === null || typeof c !== 'object') return null;
  const { asset, t, open, high, low, close, volume } = c;
  if (
    typeof asset !== 'string' || !Number.isSafeInteger(t) ||
    typeof open !== 'string' || typeof high !== 'string' ||
    typeof low !== 'string' || typeof close !== 'string' ||
    typeof volume !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) || !/^[0-9]{1,20}$/.test(high) ||
    !/^[0-9]{1,20}$/.test(low) || !/^[0-9]{1,20}$/.test(close) ||
    volume !== '0'
  ) return null;
  return { asset, t: t as number, open: BigInt(open), high: BigInt(high), low: BigInt(low), close: BigInt(close) };
}

function getState(asset: string): AssetState {
  let s = states.get(asset);
  if (!s) {
    s = { held: false, positionSizePct: 0, entryClose: 0n, entryStep: -1, candlesHeld: 0, pending: null, trendUpCount: 0, trendDownCount: 0, lastOpen: 0n, lastClose: 0n };
    states.set(asset, s);
  }
  return s;
}

function isNextStep(state: AssetState, t: number): boolean {
  return state.pending !== null && t === state.pending.t + STEP_MS;
}

function updateTrend(state: AssetState, open: bigint, close: bigint): void {
  if (close > open) { state.trendUpCount += 1; state.trendDownCount = 0; }
  else if (close < open) { state.trendDownCount += 1; state.trendUpCount = 0; }
  else { state.trendUpCount = 0; state.trendDownCount = 0; }
}

function trendStrength(open: bigint, close: bigint): number {
  if (open === 0n) return 0;
  const diff = close > open ? close - open : open - close;
  return Number((diff * 10000n) / open);
}

function anyPositionHeld(): boolean {
  for (const state of states.values()) if (state.held) return true;
  return false;
}

function anyPendingBuy(): boolean {
  for (const state of states.values()) if (state.pending && state.pending.side === 'buy') return true;
  return false;
}

function decide(candle: Candle): { action: 'hold' | 'buy' | 'sell'; pct?: number } {
  const state = getState(candle.asset);
  const { asset, t, open, high, low, close } = candle;

  // Handle pending order fill detection
  if (isNextStep(state, t)) {
    state.held = state.pending!.side === 'buy';
    if (state.held) {
      state.positionSizePct = state.pending!.pct;
      state.entryClose = close;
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

    // Check stop loss (from entry)
    const drawdownBps = trendStrength(state.entryClose, close);
    if (close < state.entryClose && drawdownBps >= STOP_LOSS_BPS) {
      state.pending = { side: 'sell', t, pct: MAX_PCT };
      state.held = false;
      return { action: 'sell', pct: MAX_PCT };
    }

    // Check take profit
    const profitBps = trendStrength(state.entryClose, close);
    if (close > state.entryClose && profitBps >= TAKE_PROFIT_BPS && state.candlesHeld >= 2) {
      state.pending = { side: 'sell', t, pct: MAX_PCT };
      state.held = false;
      state.positionSizePct = 0;
      return { action: 'sell', pct: MAX_PCT };
    }

    // Time-based exit
    if (state.candlesHeld >= MAX_HOLD_CANDLES) {
      state.pending = { side: 'sell', t, pct: MAX_PCT };
      state.held = false;
      state.positionSizePct = 0;
      return { action: 'sell', pct: MAX_PCT };
    }

    // Trend reversal exit (2 consecutive down candles below entry)
    if (state.trendDownCount >= 2 && close < state.entryClose) {
      state.pending = { side: 'sell', t, pct: MAX_PCT };
      state.held = false;
      state.positionSizePct = 0;
      return { action: 'sell', pct: MAX_PCT };
    }

    // Exit on ANY down candle (quick exit)
    if (close < open && state.candlesHeld >= 1) {
      state.pending = { side: 'sell', t, pct: MAX_PCT };
      state.held = false;
      state.positionSizePct = 0;
      return { action: 'sell', pct: MAX_PCT };
    }

    state.lastOpen = open;
    state.lastClose = close;
    return { action: 'hold' };
  }

  // No position - look for entry signals
  // Only trade if no position held anywhere and no pending buy
  if (anyPositionHeld() || anyPendingBuy()) {
    state.lastOpen = open;
    state.lastClose = close;
    return { action: 'hold' };
  }

  // Require confirmed uptrend: N consecutive up candles with sufficient strength
  if (state.trendUpCount >= TREND_CONFIRMATION_CANDLES) {
    const avgStrength = trendStrength(state.lastOpen, close);
    if (avgStrength >= MIN_TREND_STRENGTH_BPS) {
      state.pending = { side: 'buy', t, pct: MIN_PCT };
      return { action: 'buy', pct: MIN_PCT };
    }
  }

  // Also check for very strong single candle (breakout)
  const singleStrength = trendStrength(open, close);
  if (singleStrength >= MIN_TREND_STRENGTH_BPS * 3 && close > open) {
    state.pending = { side: 'buy', t, pct: MIN_PCT };
    return { action: 'buy', pct: MIN_PCT };
  }

  // Default: hold
  state.lastOpen = open;
  state.lastClose = close;
  return { action: 'hold' };
}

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

async function main(): Promise<void> {
  for await (const line of stdinLines()) {
    const candle = parseCandle(line);
    let decision: { action: 'hold' | 'buy' | 'sell'; pct?: number };
    if (candle) {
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

    const out = decision.pct !== undefined
      ? `{"action":"${decision.action}","pct":${decision.pct}}\n`
      : '{"action":"hold"}\n';
    if (!process.stdout.write(out)) {
      await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
    }
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
