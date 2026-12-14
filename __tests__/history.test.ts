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
const BACKFILL_FROM = T0 + 10 * MIN; // 5-minute boundary 10 minutes back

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

  it("draws kline history at once, then upgrades the covered candles to real footprints", async () => {
    const rows = aggRows();
    let releaseTrades: () => void = () => {};
    const tradesGate = new Promise<void>((resolve) => (releaseTrades = resolve));
    global.fetch = jest.fn(async (input: string) => {
      const url = new URL(input, "http://localhost");
      const path = url.searchParams.get("path");
      let body: unknown = [];
      if (path === "fapi/v1/klines") body = klineRows();
      if (path === "fapi/v1/aggTrades") {
        await tradesGate; // trades arrive well after the klines
        body = url.searchParams.get("fromId") ? [] : rows;
      }
      return { ok: true, status: 200, headers: new Headers({ "x-mbx-used-weight-1m": "40" }), json: async () => body } as Response;
    }) as unknown as typeof fetch;
    const store = createTerminalStore();
    const manager = new MarketDataManager(store);
    manager.subscribe("binance-futures", "BTCUSDT", "perpetual", "1m", 10, 3, ["binance-futures"]);

    // A live print while the klines load is held, then applied once.
    created[0].emit("trade", live(9_000, NOW + 1_000, 100.9));
    expect(store.getState().currentCandle).toBeNull();

    await jest.advanceTimersByTimeAsync(100);
    let { candles, currentCandle } = store.getState();
    // Klines are in before any trade history: 14:00 … 16:19, no levels yet.
    expect(candles).toHaveLength(140);
    expect(candles.every((c) => c.historical && c.levels.size === 0)).toBe(true);
    expect(candles[0].delta).toBe(20); // 2 × 60 − 100
    expect(candles.at(-1)!.cumulativeDelta).toBe(140 * 20);
    expect(currentCandle!.openTime).toBe(T0 + 20 * MIN);
    expect(currentCandle!.volume).toBe(2);

    releaseTrades();
    await jest.advanceTimersByTimeAsync(1_000);
    ({ candles, currentCandle } = store.getState());
    // 16:10 … 16:19 are now real footprints; older ones stay kline candles.
    const rebuilt = candles.filter((c) => !c.historical);
    expect(rebuilt.map((c) => c.openTime)).toEqual(Array.from({ length: 10 }, (_, i) => BACKFILL_FROM + i * MIN));
    expect(rebuilt.every((c) => c.levels.size > 0 && c.volume === 6 && c.complete)).toBe(true);
    expect(candles).toHaveLength(140);
    // The CVD chain carries through the swap.
    const before = candles[candles.indexOf(rebuilt[0]) - 1];
    expect(rebuilt[0].cumulativeDelta).toBe(before.cumulativeDelta + rebuilt[0].delta);
    // The live candle is untouched by the backfill.
    expect(currentCandle!.volume).toBe(2);
    manager.disconnect();
  });

  it("prepends older pages on scroll-back and keeps the CVD chain", async () => {
    const pages: string[] = [];
    global.fetch = jest.fn(async (input: string) => {
      const url = new URL(input, "http://localhost");
      const path = url.searchParams.get("path");
      let body: unknown = [];
      if (path === "fapi/v1/klines") {
        const end = Number(url.searchParams.get("endTime") ?? NOW);
        pages.push(url.searchParams.get("endTime") ?? "now");
        // Listing starts at 12:00: nothing older than that exists.
        body = klineRows().map((r) => [Number(r[0]) - (NOW - end > 60_000 ? 140 * MIN : 0), ...r.slice(1)]).filter((r) => Number(r[0]) <= end && Number(r[0]) >= T0 - 240 * MIN);
      }
      return { ok: true, status: 200, headers: new Headers(), json: async () => body } as Response;
    }) as unknown as typeof fetch;
    const store = createTerminalStore();
    const manager = new MarketDataManager(store);
    manager.subscribe("binance-futures", "BTCUSDT", "perpetual", "1m", 10, 3, ["binance-futures"]);
    await jest.advanceTimersByTimeAsync(100);
    const first = store.getState().candles[0];
    expect(first.openTime).toBe(T0 - 120 * MIN);

    manager.loadOlder();
    manager.loadOlder(); // one request at a time
    await jest.advanceTimersByTimeAsync(100);
    const { candles } = store.getState();
    expect(pages).toEqual(["now", String(T0 - 120 * MIN - 1)]);
    expect(candles[0].openTime).toBe(T0 - 240 * MIN);
    // Continuous: each candle's CVD is the previous one's plus its delta.
    for (let i = 1; i < candles.length; i++) expect(candles[i].cumulativeDelta).toBeCloseTo(candles[i - 1].cumulativeDelta + candles[i].delta, 6);
    const count = candles.length;

    // Nothing before the listing: further scrolls stop asking.
    manager.loadOlder();
    await jest.advanceTimersByTimeAsync(100);
    manager.loadOlder();
    await jest.advanceTimersByTimeAsync(100);
    expect(pages).toHaveLength(3);
    expect(store.getState().candles).toHaveLength(count);
    manager.disconnect();
  });

  it("goes live with the buffered prints when Binance does not answer", async () => {
    mockFetch(() => "hang");
    const store = createTerminalStore();
    const manager = new MarketDataManager(store);
    manager.subscribe("binance-futures", "BTCUSDT", "perpetual", "1m", 10, 3, ["binance-futures"]);
    created[0].emit("trade", live(1, NOW));
    await jest.advanceTimersByTimeAsync(7_000);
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
