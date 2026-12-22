// Hourly Solana Dec 22 entry: confirmed range-breakout bot for bars-replay/v1.
//
// Method (fresh for this bounty): cash by default. A symbol earns a buy only
// when its close breaks the prior 24-hour high, the 12-hour trend agrees, and
// the bar closes in the top part of its range. Candidates are ranked by
// breakout strength plus trend, sized as a slice of equity but capped so the
// modelled pool impact stays small. Exits use a volatility-scaled trailing
// stop off the peak close since entry, a hard stop, and a stale-trade cut.
// Late in the window the breakout lookback shortens so the 8-trade minimum
// is met even in a quiet tape. Deterministic: no clock, no randomness.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 24;          // hours of range a close must break
const LATE_LOOKBACK = 10;     // shorter range late in the window
const TREND_HOURS = 12;
const MIN_BARS = 26;
const SIZE_BPS = 900;         // 9% of equity per new position
const MAX_POSITIONS = 3;
const MAX_IMPACT_BPS = 40n;
const HARD_STOP = 0.94;       // sell if close falls 6% under average cost
const STALE_BARS = 36;
const TOTAL_BARS = 72;        // final window is 3 whole days of hourly bars

interface Track {
  closes: number[];
  highs: number[];
  lows: number[];
  peak: number;      // highest close while held
  heldSince: number; // seq when the position first appeared, -1 if flat
}

const tracks = new Map<string, Track>();
let buysPlaced = 0;

function track(symbol: string): Track {
  let t = tracks.get(symbol);
  if (!t) {
    t = { closes: [], highs: [], lows: [], peak: 0, heldSince: -1 };
    tracks.set(symbol, t);
  }
  return t;
}

function price(state: BarsState, symbol: string, raw: string): number {
  const scale = state.symbols.get(symbol)?.price_scale ?? 0;
  return Number(BigInt(raw)) / 10 ** scale;
}

// Mean absolute hourly move over the last n bars, as a fraction of price.
function volatility(t: Track, n: number): number {
  const c = t.closes;
  const from = Math.max(1, c.length - n);
  let sum = 0;
  let count = 0;
  for (let i = from; i < c.length; i++) {
    if (c[i - 1] > 0) {
      sum += Math.abs(c[i] / c[i - 1] - 1);
      count++;
    }
  }
  return count ? sum / count : 0.01;
}

await runBars({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    for (const bar of batch.bars) {
      const t = track(bar.symbol);
      t.closes.push(price(state, bar.symbol, bar.c));
      t.highs.push(price(state, bar.symbol, bar.h));
      t.lows.push(price(state, bar.symbol, bar.l));
      if (t.closes.length > 200) {
        t.closes.shift();
        t.highs.shift();
        t.lows.shift();
      }
    }
    if (state.warmingUp) return orders;

    const seq = state.seq - state.warmupBars;
    const late = seq >= TOTAL_BARS - 30;
    const lookback = late ? LATE_LOOKBACK : LOOKBACK;

    // --- exits first: trailing stop, hard stop, stale cut ---
    let openCount = 0;
    for (const [symbol, pos] of state.positions) {
      if (pos.qty <= 0n) continue;
      openCount++;
      const t = track(symbol);
      const close = t.closes[t.closes.length - 1];
      if (t.heldSince < 0) {
        t.heldSince = seq;
        t.peak = close;
      }
      if (close > t.peak) t.peak = close;
      const avgCost = Number(pos.cost) / 1e6 / (Number(pos.qty) / 10 ** (state.symbols.get(symbol)?.qty_scale ?? 0));
      const trail = Math.min(0.12, Math.max(0.035, 2.4 * volatility(t, 24)));
      const held = seq - t.heldSince;
      const stale = held >= STALE_BARS && close < avgCost * 1.02;
      if (close < t.peak * (1 - trail) || close < avgCost * HARD_STOP || stale) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: 250 });
        t.heldSince = -1;
        t.peak = 0;
        openCount--;
      }
    }

    // --- entries: ranked breakouts while slots remain ---
    if (openCount < MAX_POSITIONS && seq < TOTAL_BARS - 4) {
      const candidates: { symbol: string; score: number }[] = [];
      for (const bar of batch.bars) {
        const symbol = bar.symbol;
        if ((state.positions.get(symbol)?.qty ?? 0n) > 0n) continue;
        const t = track(symbol);
        const n = t.closes.length;
        if (n < Math.max(MIN_BARS, lookback + 2)) continue;
        const close = t.closes[n - 1];
        const priorHigh = Math.max(...t.highs.slice(n - 1 - lookback, n - 1));
        const trend = close / t.closes[n - 1 - TREND_HOURS] - 1;
        const range = t.highs[n - 1] - t.lows[n - 1];
        const closePos = range > 0 ? (close - t.lows[n - 1]) / range : 0.5;
        const breakout = close / priorHigh - 1;
        // Late fallback: if few buys have fired, a strong-trend close near
        // its high qualifies without a full range break, protecting the
        // 8-trade minimum in a quiet final window.
        const fallback = seq >= 60 && buysPlaced < 4 && trend > 0.01 && closePos >= 0.5;
        if (!fallback && (breakout <= 0.0005 || trend <= 0 || closePos < 0.55)) continue;
        candidates.push({ symbol, score: breakout * 3 + trend });
      }
      candidates.sort((a, b) => b.score - a.score);
      for (const cand of candidates) {
        if (openCount >= MAX_POSITIONS) break;
        let size = (state.equity * BigInt(SIZE_BPS)) / 10000n;
        const room = state.weightRoom(cand.symbol);
        if (size > room) size = room;
        if (size > state.cash) size = state.cash;
        // Shrink until modelled pool impact is acceptable.
        while (size > 0n && (state.impactBps(cand.symbol, size) ?? 0n) > MAX_IMPACT_BPS) {
          size = (size * 3n) / 4n;
        }
        if (size <= 0n) continue;
        orders.push({ side: 'buy', symbol: cand.symbol, notional_quote_units: size, max_slippage_bps: 200 });
        buysPlaced++;
        openCount++;
      }
    }
    return orders;
  },
});
