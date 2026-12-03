import { ALL_ASSETS, COMMODITIES, assetFor, isCommodity, isMetal, venuesWithData, CRYPTO_SYMBOLS } from "@/lib/config/instruments";
import { venueSupports } from "@/lib/adapters/capabilities";
import { resolveTickSize } from "@/lib/engine/analytics";

describe("commodity perpetuals", () => {
  it.each(["CLUSDT", "BZUSDT"])("lists %s on the four verified venues", (symbol) => {
    expect(venuesWithData(symbol, "perpetual")).toEqual(["binance-futures", "bybit-futures", "okx-futures", "bitget-futures"]);
    expect(venuesWithData(symbol, "spot")).toEqual([]);
    for (const venue of ["binance-futures", "bybit-futures", "okx-futures", "bitget-futures"] as const) {
      expect(venueSupports(venue, symbol, "perpetual")).toBe(true);
    }
    expect(CRYPTO_SYMBOLS).toContain(symbol);
  });

  it("classifies metals and energy as commodities, coins as neither", () => {
    expect(COMMODITIES.map((a) => a.base)).toEqual(["XAU", "XAG", "CL", "BZ"]);
    expect(isCommodity("CLUSDT") && isCommodity("XAUUSDT")).toBe(true);
    expect(isMetal("CLUSDT")).toBe(false);
    expect(isCommodity("BTCUSDT")).toBe(false);
    expect(assetFor("BZUSDT")?.name).toBe("Brent Crude Oil");
  });

  it("does not collide with a coin ticker", () => {
    const bases = ALL_ASSETS.map((a) => a.base);
    expect(new Set(bases).size).toBe(bases.length);
  });

  it("sizes oil footprint rows to one cent", () => {
    expect(resolveTickSize(86.61, "perpetual")).toBeCloseTo(0.01, 10);
    expect(resolveTickSize(94.79, "perpetual")).toBeCloseTo(0.01, 10);
  });
});
