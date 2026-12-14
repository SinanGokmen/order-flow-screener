// ============================================================
// BINANCE HISTORY — what the chart shows before the first live print
//
// Two layers, both through the /api/binance relay:
//   • Klines for every pane: OHLC, volume, trade count and the taker-buy
//     volume, which gives each candle's delta and the CVD without any
//     per-price detail.
//   • Aggregate trades for the last few minutes, replayed through the normal
//     trade path so those candles get a real footprint (bid × ask per price).
//
// Aggregate trades cost request weight (20 per page of 1000 on futures), and
// Binance answers 429 and then bans the IP (418) when the per-minute budget is
// overrun. Pages are capped, paced, and stop as soon as the budget runs low
// or Binance refuses. One fetch per symbol is shared by every pane.
// ============================================================

import { fetchBinance } from "@/lib/adapters/binanceRest";
import type { MarketType, NormalizedTrade, Timeframe, Venue } from "@/lib/types/market";

export interface HistoryKline {
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /** Volume bought by takers (aggressive buys). */
  takerBuy: number;
  trades: number;
}

/** Minutes of real footprint rebuilt from aggregate trades. */
export const BACKFILL_MINUTES = 10;
/** At most this many pages (1000 trades each) per backfill. */
export const MAX_TRADE_PAGES = 50;
/** Stop paging once Binance reports this much of the 2400/min weight used. */
const WEIGHT_CEILING = 1500;
const PAGE_DELAY_MS = 60;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function historyVenue(marketType: MarketType): Venue {
  return marketType === "spot" ? "binance-spot" : "binance-futures";
}

/** Up to `limit` klines ending at `endTime` (default: now), oldest first. */
export async function fetchKlines(symbol: string, marketType: MarketType, timeframe: Timeframe, limit: number, endTime?: number, signal?: AbortSignal): Promise<HistoryKline[]> {
  const path = marketType === "spot" ? "api/v3/klines" : "fapi/v1/klines";
  const response = await fetchBinance(path, { symbol, interval: timeframe, limit, endTime }, { signal });
  if (!response.ok) throw new Error(`klines HTTP ${response.status}`);
  const rows = (await response.json()) as unknown[][];
  return rows.map((k) => ({
    openTime: Number(k[0]),
    open: Number(k[1]),
    high: Number(k[2]),
    low: Number(k[3]),
    close: Number(k[4]),
    volume: Number(k[5]),
    trades: Number(k[8]),
    takerBuy: Number(k[9]),
  }));
}

interface AggTrade {
  a: number; // aggregate trade id
  p: string;
  q: string;
  T: number;
  m: boolean; // buyer is maker → aggressive sell
}

export interface TradeHistory {
  trades: NormalizedTrade[];
  /** False when paging stopped early (budget, refusal or page cap). */
  complete: boolean;
}

function toTrade(t: AggTrade, symbol: string, marketType: MarketType): NormalizedTrade {
  const price = parseFloat(t.p);
  const quantity = parseFloat(t.q);
  const venue = historyVenue(marketType);
  return {
    id: `${venue === "binance-spot" ? "bs" : "bf"}-${t.a}`,
    venue,
    symbol,
    timestamp: t.T,
    localTimestamp: t.T,
    price,
    quantity,
    quoteVolume: price * quantity,
    side: t.m ? "sell" : "buy",
    marketType,
    sequence: t.a,
  };
}

/** Aggregate trades in [startTime, endTime), oldest first. */
export async function fetchAggTrades(symbol: string, marketType: MarketType, startTime: number, endTime: number, signal?: AbortSignal): Promise<TradeHistory> {
  const path = marketType === "spot" ? "api/v3/aggTrades" : "fapi/v1/aggTrades";
  const out: NormalizedTrade[] = [];
  let fromId: number | null = null;
  for (let page = 0; page < MAX_TRADE_PAGES; page++) {
    const params: Record<string, string | number> = { symbol, limit: 1000 };
    if (fromId === null) {
      params.startTime = startTime;
      params.endTime = Math.min(endTime, startTime + 3_600_000 - 1);
    } else params.fromId = fromId;
    const response = await fetchBinance(path, params, { signal });
    if (!response.ok) return { trades: out, complete: false };
    const rows = (await response.json()) as AggTrade[];
    if (!Array.isArray(rows) || rows.length === 0) return { trades: out, complete: true };
    for (const row of rows) {
      if (row.T >= endTime) return { trades: out, complete: true };
      if (row.T >= startTime) out.push(toTrade(row, symbol, marketType));
    }
    fromId = rows[rows.length - 1].a + 1;
    const used = Number(response.headers.get("x-mbx-used-weight-1m"));
    if (used >= WEIGHT_CEILING) return { trades: out, complete: false };
    await sleep(PAGE_DELAY_MS);
  }
  return { trades: out, complete: false };
}

// ─── Shared per symbol ───────────────────────────────────────────
// Panes subscribe within moments of each other; they share one paging run.

interface CacheEntry {
  start: number;
  end: number;
  created: number;
  promise: Promise<TradeHistory>;
}
const cache = new Map<string, CacheEntry>();
const CACHE_MS = 60_000;

/** Trades since `startTime`, shared with any pane that asked within the last minute. */
export function sharedAggTrades(symbol: string, marketType: MarketType, startTime: number, now = Date.now()): Promise<TradeHistory> {
  const key = `${marketType}:${symbol}`;
  const hit = cache.get(key);
  if (hit && now - hit.created < CACHE_MS && hit.start <= startTime) {
    return hit.promise.then((h) => ({ trades: h.trades.filter((t) => t.timestamp >= startTime), complete: h.complete }));
  }
  const entry: CacheEntry = { start: startTime, end: now, created: now, promise: fetchAggTrades(symbol, marketType, startTime, now) };
  entry.promise.catch(() => cache.delete(key));
  cache.set(key, entry);
  return entry.promise;
}

export function clearHistoryCache(): void {
  cache.clear();
}
