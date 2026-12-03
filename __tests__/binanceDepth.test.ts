import { BinanceDepthSync, type DepthDiffEvent } from "@/lib/adapters/binanceDepthSync";
import { BinanceFuturesAdapter } from "@/lib/adapters/binance";
import { binanceRestUrl, resolveBinanceUpstream } from "@/lib/adapters/binanceRest";
import type { BaseExchangeAdapter } from "@/lib/adapters/base";
import type { NormalizedOrderBook } from "@/lib/types/market";

const ev = (U: number, u: number, pu: number, b: [string, string][] = [], a: [string, string][] = [], T?: number): DepthDiffEvent => ({ U, u, pu, b, a, T });

describe("BinanceDepthSync", () => {
  it("buffers until the snapshot, drops stale events and bridges U <= L <= u", () => {
    const sync = new BinanceDepthSync();
    expect(sync.onEvent(ev(90, 95, 89, [["100", "9"]]))).toBe("buffered"); // older than the snapshot
    expect(sync.onEvent(ev(96, 105, 95, [["100", "2"]]))).toBe("buffered"); // straddles L = 100
    expect(sync.onEvent(ev(106, 110, 105, [], [["101", "0"]]))).toBe("buffered");
    expect(sync.synced).toBe(false);

    const result = sync.onSnapshot({ lastUpdateId: 100, bids: [["100", "1"], ["99", "4"]], asks: [["101", "3"], ["102", "5"]] });
    expect(result).toBe("synced");
    expect(sync.synced).toBe(true);
    // The stale event (u < L) was not applied; the bridging and following ones were.
    expect(sync.bids.get(100)).toBe(2);
    expect(sync.bids.get(99)).toBe(4);
    expect(sync.asks.has(101)).toBe(false);
    expect(sync.asks.get(102)).toBe(5);
  });

  it("applies live events in pu order and reports a gap", () => {
    const sync = new BinanceDepthSync();
    sync.onSnapshot({ lastUpdateId: 50, bids: [["10", "1"]], asks: [["11", "1"]] });
    expect(sync.onEvent(ev(40, 49, 39))).toBe("ignored");
    expect(sync.onEvent(ev(48, 55, 47, [["10", "3"]], [], 1_700_000_000_123))).toBe("applied");
    expect(sync.exchangeTime).toBe(1_700_000_000_123);
    expect(sync.onEvent(ev(56, 60, 55, [["9", "2"]]))).toBe("applied");
    expect(sync.bids.get(9)).toBe(2);
    // A duplicate of an already-applied event is ignored, not a gap.
    expect(sync.onEvent(ev(56, 60, 55))).toBe("ignored");
    // pu 70 does not match the last u (60): an update was missed.
    expect(sync.onEvent(ev(71, 75, 70))).toBe("gap");
    expect(sync.synced).toBe(false);
    expect(sync.bids.size).toBe(0);
  });

  it("asks for a new snapshot when the stream is already past it", () => {
    const sync = new BinanceDepthSync();
    sync.onEvent(ev(200, 210, 199));
    expect(sync.onSnapshot({ lastUpdateId: 150, bids: [], asks: [] })).toBe("stale");
    expect(sync.synced).toBe(false);
  });

  it("rejects a first live event that does not cover the snapshot id", () => {
    const sync = new BinanceDepthSync();
    sync.onSnapshot({ lastUpdateId: 100, bids: [], asks: [] });
    expect(sync.onEvent(ev(120, 130, 119))).toBe("gap");
  });
});

describe("BinanceFuturesAdapter diff-depth book", () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
    jest.useRealTimers();
  });

  function feed(adapter: BaseExchangeAdapter, payload: unknown): void {
    (adapter as unknown as { handleMessage: (m: unknown) => void }).handleMessage(payload);
  }

  it("fetches the snapshot through the relay and emits a full book with the exchange time", async () => {
    const urls: string[] = [];
    global.fetch = jest.fn(async (url: string) => {
      urls.push(url);
      return { ok: true, json: async () => ({ lastUpdateId: 100, bids: [["50000", "1"], ["49990", "2"]], asks: [["50010", "3"]] }) } as Response;
    }) as unknown as typeof fetch;

    const adapter = new BinanceFuturesAdapter("BTCUSDT");
    (adapter as unknown as { active: boolean }).active = true;
    const books: NormalizedOrderBook[] = [];
    adapter.on("orderbook", (b) => books.push(b));

    feed(adapter, { e: "depthUpdate", s: "BTCUSDT", E: 1_700_000_000_500, T: 1_700_000_000_490, U: 95, u: 104, pu: 94, b: [["50000", "4"]], a: [] });
    expect(books).toHaveLength(0);
    await (adapter as unknown as { loadSnapshot: () => Promise<void> }).loadSnapshot();

    expect(urls[0]).toBe("/api/binance?path=fapi%2Fv1%2Fdepth&symbol=BTCUSDT&limit=1000");
    expect(books).toHaveLength(1);
    expect(books[0].bids.map((l) => [l.price, l.size])).toEqual([[50000, 4], [49990, 2]]);
    expect(books[0].timestamp).toBe(1_700_000_000_490);
    expect(books[0].localTimestamp).toBeGreaterThan(books[0].timestamp);

    // Later events apply in order; the deep book reaches the heatmap.
    feed(adapter, { e: "depthUpdate", s: "BTCUSDT", T: 1_700_000_000_600, U: 105, u: 106, pu: 104, b: [["49980", "7"]], a: [] });
    expect(books).toHaveLength(2);
    expect(adapter.depthSides()?.bids.get(49980)).toBe(7);
    adapter.disconnect();
  });

  it("drops the book on a sequence gap and stops emitting until resynced", async () => {
    global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ lastUpdateId: 10, bids: [["1", "1"]], asks: [["2", "1"]] }) }) as Response) as unknown as typeof fetch;
    const adapter = new BinanceFuturesAdapter("BTCUSDT");
    (adapter as unknown as { active: boolean }).active = true;
    const books: NormalizedOrderBook[] = [];
    adapter.on("orderbook", (b) => books.push(b));
    feed(adapter, { e: "depthUpdate", U: 9, u: 11, pu: 8, b: [], a: [] });
    await (adapter as unknown as { loadSnapshot: () => Promise<void> }).loadSnapshot();
    expect(books).toHaveLength(1);
    feed(adapter, { e: "depthUpdate", U: 20, u: 21, pu: 19, b: [["1", "5"]], a: [] });
    expect(books).toHaveLength(1);
    expect(adapter.depthSides()).toBeNull();
    adapter.disconnect();
  });
});

describe("Binance REST relay", () => {
  it("builds same-origin relay URLs", () => {
    expect(binanceRestUrl("fapi/v1/klines", { symbol: "ETHUSDT", interval: "5m", limit: 289, startTime: undefined }))
      .toBe("/api/binance?path=fapi%2Fv1%2Fklines&symbol=ETHUSDT&interval=5m&limit=289");
  });

  it("maps allowlisted paths to their Binance host", () => {
    expect(resolveBinanceUpstream(new URLSearchParams("path=fapi/v1/klines&symbol=BTCUSDT&interval=5m&limit=10")))
      .toBe("https://fapi.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=5m&limit=10");
    expect(resolveBinanceUpstream(new URLSearchParams("path=futures/data/openInterestHist&symbol=BTCUSDT&period=1h&limit=168")))
      .toBe("https://fapi.binance.com/futures/data/openInterestHist?symbol=BTCUSDT&period=1h&limit=168");
    expect(resolveBinanceUpstream(new URLSearchParams("path=api/v3/klines&symbol=BTCUSDT&interval=5m&startTime=1&endTime=2&limit=1000")))
      .toBe("https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=5m&startTime=1&endTime=2&limit=1000");
    expect(resolveBinanceUpstream(new URLSearchParams("path=fapi/v1/fundingInfo"))).toBe("https://fapi.binance.com/fapi/v1/fundingInfo");
  });

  it("refuses anything outside the allowlist", () => {
    for (const q of [
      "path=fapi/v1/order&symbol=BTCUSDT",
      "path=fapi/v1/klines&symbol=BTCUSDT&signature=abc",
      "path=fapi/v1/klines&symbol=btc/../x",
      "path=fapi/v1/klines&symbol=BTCUSDT&limit=10;rm",
      "path=../../evil",
      "path=__proto__",
      "",
    ]) {
      expect(resolveBinanceUpstream(new URLSearchParams(q))).toBeNull();
    }
  });
});
