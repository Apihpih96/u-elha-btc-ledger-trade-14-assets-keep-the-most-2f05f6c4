// Local Backtest Harness for BTC Ledger Bot
// Simulates the exact market mechanics from the competition rules

import { spawn, ChildProcess } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';

interface Candle {
  t: number;
  o: bigint;
  h: bigint;
  l: bigint;
  c: bigint;
}

interface BotInput {
  asset: string;
  t: number;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string;
}

interface BotOutput {
  action: 'hold' | 'buy' | 'sell';
  pct?: number;
}

interface Position {
  asset: string;
  qty: bigint; // in 10^-12 units
  entryPrice: bigint; // pBTC per unit at fill
}

interface Order {
  side: 'buy' | 'sell';
  asset: string;
  pct: number;
  decidedAtStep: number;
  spendPbtc: bigint;
}

const START_PBTC = 1_000_000_000_000n;
const FEE_BPS = 30n; // 0.3%
const FEE_NUMERATOR = 10000n - FEE_BPS; // 9970
const FEE_DENOMINATOR = 10000n;
const MIN_TRADE_PCT = 20;
const MAX_TRADE_PCT = 100;
const STEP_MS = 15 * 60_000;

function value(qty: bigint, price: bigint): bigint {
  return (qty * price) / 1_000_000_000_000n;
}

function loadCandles(filePath: string): Promise<Candle[]> {
  return new Promise((resolve, reject) => {
    const candles: Candle[] = [];
    const stream = createReadStream(filePath)
      .pipe(createGunzip());
    const rl = createInterface({ input: stream, crlfDelay: Infinity });

    rl.on('line', (line) => {
      try {
        const c = JSON.parse(line);
        candles.push({
          t: c.t,
          o: BigInt(c.o),
          h: BigInt(c.h),
          l: BigInt(c.l),
          c: BigInt(c.c),
        });
      } catch {
        // Skip invalid lines
      }
    });

    rl.on('close', () => resolve(candles));
    rl.on('error', reject);
  });
}

async function runBacktest(botPath: string, datasetDir: string) {
  console.log('Loading candles...');

  const [btcCandles, ethCandles, solCandles, rayCandles] = await Promise.all([
    loadCandles(`${datasetDir}/BTC.ndjson.gz`),
    loadCandles(`${datasetDir}/ETH.ndjson.gz`),
    loadCandles(`${datasetDir}/SOL.ndjson.gz`),
    loadCandles(`${datasetDir}/RAY.ndjson.gz`),
  ]);

  console.log(`Loaded ${btcCandles.length} BTC, ${ethCandles.length} ETH, ${solCandles.length} SOL, ${rayCandles.length} RAY candles`);

  // Build steps - each step has up to 3 asset candles (ETH, SOL, RAY)
  // BTC is the quote currency, used to convert USD prices to BTC prices
  const steps = btcCandles.length;
  const assets = ['ETH', 'SOL', 'RAY'];
  const assetCandles = { ETH: ethCandles, SOL: solCandles, RAY: rayCandles };

  // Spawn bot process
  const bot = spawn('node', [botPath], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });

  let btcBalance = START_PBTC;
  const positions = new Map<string, Position>();
  const pendingOrders: Order[] = [];
  const equityCurve: bigint[] = [START_PBTC];
  let peakEquity = START_PBTC;
  let worstDrawdown = 0n;
  let totalTrades = 0;
  let filledTrades = 0;

  let stepIndex = 0;
  let botReady = true;
  let inputBuffer = '';
  let outputBuffer = '';

  // Send lines to bot
  function sendToBot(line: string) {
    return new Promise<void>((resolve) => {
      bot.stdin.write(line + '\n', () => resolve());
    });
  }

  // Read bot responses
  const botOutputPromise = new Promise<string[]>((resolve) => {
    const responses: string[] = [];
    bot.stdout.on('data', (data) => {
      outputBuffer += data.toString();
      let nlIndex;
      while ((nlIndex = outputBuffer.indexOf('\n')) !== -1) {
        const line = outputBuffer.slice(0, nlIndex).trim();
        outputBuffer = outputBuffer.slice(nlIndex + 1);
        if (line) responses.push(line);
      }
    });
    bot.on('close', () => {
      if (outputBuffer.trim()) responses.push(outputBuffer.trim());
      resolve(responses);
    });
  });

  // Process each step
  for (stepIndex = 0; stepIndex < steps; stepIndex++) {
    const btcCandle = btcCandles[stepIndex];
    const btcPriceUsd = btcCandle.c; // USD price of BTC (USDC per BTC)

    // Fill pending orders from previous step at this step's opens
    if (stepIndex > 0) {
      const ordersToFill = [...pendingOrders];
      pendingOrders.length = 0;

      for (const order of ordersToFill) {
        const assetCandle = assetCandles[order.asset][stepIndex];
        if (!assetCandle) {
          console.log(`  Order rejected (no_candle): ${order.side} ${order.asset} at step ${stepIndex}`);
          continue;
        }

        const fillPrice = assetCandle.o; // Fill at open

        if (order.side === 'buy') {
          // Quantity = floor(floor(spend * 9970 / 10000) * 10^12 / open)
          const spendAfterFee = (order.spendPbtc * FEE_NUMERATOR) / FEE_DENOMINATOR;
          const qty = (spendAfterFee * 1_000_000_000_000n) / fillPrice;

          if (qty === 0n) {
            console.log(`  Buy rejected (zero_qty): ${order.asset} at step ${stepIndex}`);
            continue;
          }

          btcBalance -= order.spendPbtc;
          positions.set(order.asset, { asset: order.asset, qty, entryPrice: fillPrice });
          filledTrades++;
          console.log(`  Filled BUY: ${order.asset} qty=${qty} @ ${fillPrice} pBTC (spend=${order.spendPbtc})`);
        } else {
          // Sell
          const position = positions.get(order.asset);
          if (!position || position.qty === 0n) {
            console.log(`  Sell rejected (no_position): ${order.asset} at step ${stepIndex}`);
            continue;
          }

          // Amount to sell = floor(floor(E * N / 100) * 10^12 / latest_close) or whole position
          // For 100% sell, sell entire position
          const sellQty = order.pct === 100 ? position.qty :
            ((position.qty * 1_000_000_000_000n) / position.entryPrice * BigInt(order.pct)) / 100n;

          if (sellQty === 0n) {
            console.log(`  Sell rejected (zero_qty): ${order.asset} at step ${stepIndex}`);
            continue;
          }

          const proceeds = value(sellQty, fillPrice);
          const proceedsAfterFee = (proceeds * FEE_NUMERATOR) / FEE_DENOMINATOR;
          btcBalance += proceedsAfterFee;

          position.qty -= sellQty;
          if (position.qty === 0n) {
            positions.delete(order.asset);
          }
          filledTrades++;
          console.log(`  Filled SELL: ${order.asset} qty=${sellQty} @ ${fillPrice} pBTC (proceeds=${proceedsAfterFee})`);
        }
      }
    }

    // Calculate total holdings (equity) at this step's closes
    let totalHoldings = btcBalance;
    for (const [asset, position] of positions) {
      const assetCandle = assetCandles[asset][stepIndex];
      if (assetCandle) {
        totalHoldings += value(position.qty, assetCandle.c);
      }
    }

    equityCurve.push(totalHoldings);
    if (totalHoldings > peakEquity) peakEquity = totalHoldings;
    const drawdown = peakEquity - totalHoldings;
    const drawdownPct = (drawdown * 1_000_000n) / peakEquity; // in millionths
    if (drawdownPct > worstDrawdown) worstDrawdown = drawdownPct;

    // Send candle lines for this step (in order ETH, SOL, RAY)
    for (const asset of assets) {
      const assetCandle = assetCandles[asset][stepIndex];
      if (!assetCandle) continue;

      // Convert USD prices to BTC prices: asset_usd / btc_usd
      // Both are in USDC with scale 12, so result is in pBTC per unit
      const open = (assetCandle.o * 1_000_000_000_000n) / btcPriceUsd;
      const high = (assetCandle.h * 1_000_000_000_000n) / btcPriceUsd;
      const low = (assetCandle.l * 1_000_000_000_000n) / btcPriceUsd;
      const close = (assetCandle.c * 1_000_000_000_000n) / btcPriceUsd;

      const input: BotInput = {
        asset,
        t: assetCandle.t,
        open: open.toString(),
        high: high.toString(),
        low: low.toString(),
        close: close.toString(),
        volume: '0',
      };

      await sendToBot(JSON.stringify(input));
    }
  }

  // Close bot stdin and wait for responses
  bot.stdin.end();
  const responses = await botOutputPromise;
  console.log(`Bot produced ${responses.length} responses`);

  // Final liquidation: sell all positions at latest close with fee
  console.log('\nFinal liquidation...');
  for (const [asset, position] of positions) {
    // Find latest available close for this asset
    let latestClose: bigint | null = null;
    for (let i = steps - 1; i >= 0; i--) {
      const c = assetCandles[asset][i];
      if (c) {
        const btcCandle = btcCandles[i];
        latestClose = (c.c * 1_000_000_000_000n) / btcCandle.c;
        break;
      }
    }

    if (latestClose !== null) {
      const proceeds = value(position.qty, latestClose);
      const proceedsAfterFee = (proceeds * FEE_NUMERATOR) / FEE_DENOMINATOR;
      btcBalance += proceedsAfterFee;
      console.log(`  Liquidated ${asset}: qty=${position.qty} @ ${latestClose} pBTC = ${proceedsAfterFee} pBTC`);
    }
  }

  const finalBtc = btcBalance;
  const score = (finalBtc * (peakEquity - worstDrawdown)) / peakEquity;

  console.log('\n=== BACKTEST RESULTS ===');
  console.log(`Final BTC: ${finalBtc} pBTC (${Number(finalBtc) / 1e12} BTC)`);
  console.log(`Peak Equity: ${peakEquity} pBTC`);
  console.log(`Worst Drawdown: ${worstDrawdown} ppm (${Number(worstDrawdown) / 1e6 * 100}%)`);
  console.log(`Score: ${score} pBTC (${Number(score) / 1e12} BTC)`);
  console.log(`Filled Trades: ${filledTrades}`);
  console.log(`Equity Curve Length: ${equityCurve.length}`);

  // Save equity curve for analysis
  const fs = await import('node:fs');
  fs.writeFileSync('equity_curve.json', JSON.stringify(equityCurve.map(e => Number(e) / 1e12), null, 2));
  console.log('Equity curve saved to equity_curve.json');

  return { finalBtc, peakEquity, worstDrawdown, score, filledTrades, equityCurve };
}

// Run backtest
const datasetDir = process.argv[2] || '/home/hatch/workspace/makefun/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4-kit/dataset/candles';
const botPath = process.argv[3] || '/home/hatch/workspace/makefun/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4-bot/main.ts';

runBacktest(botPath, datasetDir).catch(console.error);