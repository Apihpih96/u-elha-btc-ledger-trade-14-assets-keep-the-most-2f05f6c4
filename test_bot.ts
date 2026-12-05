// Test bot by piping practice data through it
import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';

const PBTC_PER_BTC = 10n ** 12n;
const STEP_MS = 15 * 60_000;

interface QuoteCandle {
  t: number;
  o: bigint;
  h: bigint;
  l: bigint;
  c: bigint;
  v: bigint;
}

interface UsdCandleInput {
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
}

const max = (...xs: bigint[]): bigint => xs.reduce((a, b) => (b > a ? b : a));
const min = (...xs: bigint[]): bigint => xs.reduce((a, b) => (b < a ? b : a));

function btcQuotedCandle(asset: string, a: QuoteCandle, btc: QuoteCandle) {
  const o = (a.o * PBTC_PER_BTC) / btc.o;
  const c = (a.c * PBTC_PER_BTC) / btc.c;
  return {
    asset,
    t: a.t,
    o,
    h: max(o, c, (a.h * PBTC_PER_BTC) / btc.l),
    l: min(o, c, (a.l * PBTC_PER_BTC) / btc.h),
    c,
    v: (a.v * PBTC_PER_BTC) / btc.c,
  };
}

function quoteCandleOf(line: UsdCandleInput): QuoteCandle {
  return { t: line.t, o: BigInt(line.o), h: BigInt(line.h), l: BigInt(line.l), c: BigInt(line.c), v: 0n };
}

function byClose(what: string, candles: readonly QuoteCandle[], windowStart: number, windowEnd: number): Map<number, QuoteCandle> {
  const out = new Map<number, QuoteCandle>();
  for (const cd of candles) {
    if (!Number.isSafeInteger(cd.t) || cd.t <= windowStart || cd.t > windowEnd || (cd.t - windowStart) % STEP_MS !== 0) {
      throw new Error(`${what}'s candle closing at ${cd.t} is not a 15-minute close of the window`);
    }
    if (out.has(cd.t)) throw new Error(`${what} has two candles closing at ${cd.t}`);
    out.set(cd.t, cd);
  }
  return out;
}

async function loadCandles(filePath: string): Promise<QuoteCandle[]> {
  const candles: QuoteCandle[] = [];
  const stream = createReadStream(filePath).pipe(createGunzip());
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim()) {
      try {
        const parsed = JSON.parse(line);
        candles.push(quoteCandleOf(parsed));
      } catch {
        // skip malformed
      }
    }
  }
  return candles;
}

async function main() {
  const kitDir = '/home/hatch/workspace/makefun/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4-kit';
  const datasetDir = join(kitDir, 'dataset');

  // Load manifest
  const manifest = JSON.parse(await readFile(join(datasetDir, 'manifest.json'), 'utf8'));
  const universe = manifest.universe as string[];
  const window = manifest.window as { start_ms: number; end_ms: number; steps: number };

  console.error(`Loading practice dataset: ${window.steps} steps, universe: ${universe.join(', ')}`);

  // Load candles
  const btcCandles = await loadCandles(join(datasetDir, 'candles/BTC.ndjson.gz'));
  const assets = new Map<string, QuoteCandle[]>();
  for (const asset of universe) {
    assets.set(asset, await loadCandles(join(datasetDir, `candles/${asset}.ndjson.gz`)));
  }

  const btcAt = byClose('BTC', btcCandles, window.start_ms, window.end_ms);
  const assetAt = universe.map((asset) => {
    const series = assets.get(asset)!;
    return [asset, byClose(asset, series, window.start_ms, window.end_ms)] as const;
  });

  // Spawn bot process
  const bot = spawn('node', ['main.ts'], {
    cwd: '/home/hatch/workspace/makefun/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4-bot',
    stdio: ['pipe', 'pipe', 'inherit']
  });

  let lineCount = 0;
  let buyCount = 0;
  let sellCount = 0;
  let holdCount = 0;

  // Generate and send candle lines
  for (let k = 0; k < window.steps; k++) {
    const t = window.start_ms + (k + 1) * STEP_MS;
    const b = btcAt.get(t);
    if (b !== undefined) {
      for (const [asset, at] of assetAt) {
        const a = at.get(t);
        if (a !== undefined) {
          const candle = btcQuotedCandle(asset, a, b);
          const line = `{"asset":${JSON.stringify(candle.asset)},"t":${candle.t},"open":"${candle.o}","high":"${candle.h}","low":"${candle.l}","close":"${candle.c}","volume":"${candle.v}"}\n`;
          bot.stdin.write(line);
          lineCount++;
        }
      }
    }
  }

  bot.stdin.end();

  // Read responses
  const rl = createInterface({ input: bot.stdout, crlfDelay: Infinity });
  for await (const response of rl) {
    try {
      const d = JSON.parse(response);
      if (d.action === 'buy') buyCount++;
      else if (d.action === 'sell') sellCount++;
      else holdCount++;
    } catch {
      holdCount++;
    }
  }

  await new Promise(resolve => bot.on('close', resolve));

  console.error(`\n=== BOT TEST RESULTS ===`);
  console.error(`Lines sent: ${lineCount}`);
  console.error(`Buy: ${buyCount}, Sell: ${sellCount}, Hold: ${holdCount}`);
  console.error(`Total responses: ${buyCount + sellCount + holdCount}`);
}

main().catch(console.error);
