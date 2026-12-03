import { EventEmitter } from "events";
import type { NormalizedTrade, Venue, VenueConnection } from "@/lib/types/market";

const created: Array<EventEmitter & { connection: () => VenueConnection }> = [];
jest.mock("@/lib/adapters/exchanges", () => ({
  createAdapter: (venue: Venue) => {
    const adapter = Object.assign(new EventEmitter(), {
      venue,
      connect: jest.fn(),
      disconnect: jest.fn(),
      connection: (): VenueConnection => ({ venue, status: "live", lastHeartbeat: 1, reconnectAttempts: 0 }),
    });
    created.push(adapter);
    return adapter;
  },
}));

import { createTerminalStore } from "@/lib/store/terminalStore";
import { MarketDataManager } from "@/lib/managers/marketDataManager";
import { clearHistoryCache, fetchAggTrades } from "@/lib/history/binanceHistory";

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 3, 16, 0, 0);
const NOW = T0 + 20 * MIN + 30_000; // 16:20:30
const BACKFILL_FROM = T0 + 5 * MIN; // 5-minute boundary 15 minutes back

/** Klines: one per minute from 14:00 up to the live 16:20 candle, 100 BTC each, 60 bought. */
function klineRows(): unknown[][] {
  const rows: unknown[][] = [];
  for (let t = T0 - 120 * MIN; t <= T0 + 20 * MIN; t += MIN) rows.push([t, "100", "101", "99", "100.5", "100", t + MIN - 1, "0", 50, "60", "0", "0"]);
  return rows;
}

/** One aggregate trade every 10 s from the backfill start to NOW; ids from 1000. */
const aggRows = () => {
  const rows: { a: number; p: string; q: string; T: number; m: boolean }[] = [];
  let id = 1000;
  for (let t = BACKFILL_FROM; t < NOW; t += 10_000) rows.push({ a: id++, p: (100 + (id % 7) * 0.1).toFixed(1), q: "1", T: t, m: id % 2 === 0 });
  return rows;
};

function mockFetch(handler: (url: URL) => unknown) {
  global.fetch = jest.fn(async (input: string) => {
    const url = new URL(input, "http://localhost");
    const body = handler(url);
    if (body === "hang") return new Promise(() => {});
    return { ok: true, status: 200, headers: new Headers({ "x-mbx-used-weight-1m": "40" }), json: async () => body } as Response;
  }) as unknown as typeof fetch;
}

const live = (id: number, t: number, price = 100.2): NormalizedTrade => ({
  id: `bf-${id}`, venue: "binance-futures", symbol: "BTCUSDT", timestamp: t, localTimestamp: t + 50, price, quantity: 2, quoteVolume: price * 2, side: "buy", marketType: "perpetual", sequence: id,
});

describe("history backfill", () => {
  const realFetch = global.fetch;
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
    created.length = 0;
    clearHistoryCache();
  });
  afterEach(() => {
    global.fetch = realFetch;
    jest.useRealTimers();
  });

  it("seeds kline candles, rebuilds a real footprint from trades and applies each live print once", async () => {
    const rows = aggRows();
    mockFetch((url) => {
      const path = url.searchParams.get("path");
      if (path === "fapi/v1/klines") return klineRows();
      if (path === "fapi/v1/aggTrades") return url.searchParams.get("fromId") ? [] : rows;
      return [];
    });
    const store = createTerminalStore();
    const manager = new MarketDataManager(store);
    manager.subscribe("binance-futures", "BTCUSDT", "perpetual", "1m", 10, 3, ["binance-futures"]);

    // Live prints arrive while history loads; the first two repeat backfill ids.
    const lastHistoryId = rows[rows.length - 1].a;
    created[0].emit("trade", live(lastHistoryId - 1, rows[rows.length - 2].T));
    created[0].emit("trade", live(lastHistoryId, rows[rows.length - 1].T));
    created[0].emit("trade", live(lastHistoryId + 1, NOW + 1_000, 100.9));
    expect(store.getState().candles).toHaveLength(0);

    await jest.advanceTimersByTimeAsync(1_000);
    const { candles, currentCandle } = store.getState();

    // Kline history: everything before the backfill, no levels, delta from taker buys.
    const history = candles.filter((c) => c.historical);
    expect(history.length).toBe(125); // 14:00 … 16:04
    expect(history.at(-1)!.openTime).toBe(BACKFILL_FROM - MIN);
    expect(history[0].delta).toBe(20); // 2 × 60 − 100
    expect(history.at(-1)!.cumulativeDelta).toBe(125 * 20);
    expect(history.every((c) => c.levels.size === 0)).toBe(true);

    // Backfilled candles carry real per-price levels and continue the CVD.
    const rebuilt = candles.filter((c) => !c.historical);
    expect(rebuilt[0].openTime).toBe(BACKFILL_FROM);
    expect(rebuilt.length).toBe(15); // 16:05 … 16:19
    expect(rebuilt.every((c) => c.levels.size > 0 && c.volume === 6)).toBe(true);
    expect(rebuilt[0].cumulativeDelta).toBe(125 * 20 + rebuilt[0].delta);

    // The live candle holds 3 backfilled prints + the one new live print (2), not the repeats.
    expect(currentCandle!.openTime).toBe(T0 + 20 * MIN);
    expect(currentCandle!.volume).toBe(3 + 2);
    expect(currentCandle!.close).toBe(100.9);
    manager.disconnect();
  });

  it("goes live with the buffered prints when Binance does not answer", async () => {
    mockFetch(() => "hang");
    const store = createTerminalStore();
    const manager = new MarketDataManager(store);
    manager.subscribe("binance-futures", "BTCUSDT", "perpetual", "1m", 10, 3, ["binance-futures"]);
    created[0].emit("trade", live(1, NOW));
    await jest.advanceTimersByTimeAsync(29_000);
    expect(store.getState().currentCandle).toBeNull();
    await jest.advanceTimersByTimeAsync(1_500);
    expect(store.getState().currentCandle?.volume).toBe(2);
    expect(store.getState().candles.some((c) => c.historical)).toBe(false);
    manager.disconnect();
  });

  it("does not load history for venues it cannot speak for", async () => {
    mockFetch(() => klineRows());
    const store = createTerminalStore();
    const manager = new MarketDataManager(store);
    manager.subscribe("bybit-futures", "BTCUSDT", "perpetual", "1m", 10, 3, ["bybit-futures"]);
    expect(global.fetch).not.toHaveBeenCalled();
    manager.disconnect();
  });

  it("stops paging when Binance refuses and reports the backfill as incomplete", async () => {
    let calls = 0;
    global.fetch = jest.fn(async () => {
      calls++;
      if (calls === 1) return { ok: true, status: 200, headers: new Headers(), json: async () => [{ a: 1, p: "1", q: "1", T: NOW - 5_000, m: false }] } as Response;
      return { ok: false, status: 429, headers: new Headers(), json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;
    const pending = fetchAggTrades("BTCUSDT", "perpetual", NOW - 60_000, NOW);
    await jest.advanceTimersByTimeAsync(500);
    const result = await pending;
    expect(result.complete).toBe(false);
    expect(result.trades).toHaveLength(1);
    expect(calls).toBe(2);
  });
});
