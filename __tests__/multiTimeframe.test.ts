import { EventEmitter } from "events";
import type { Venue, VenueConnection } from "@/lib/types/market";

// The real pool is exercised here: panes must share one adapter per venue.
// Only adapter construction is faked, so no socket is opened.
const created: Array<EventEmitter & { connect: jest.Mock; disconnect: jest.Mock; connection: () => VenueConnection }> = [];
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
import { validTimeframes } from "@/lib/store/uiStore";

const T0 = Date.UTC(2026, 11, 3, 10, 0, 0);

function trade(price: number, timestamp: number) {
  return { id: `t-${timestamp}`, venue: "binance-futures" as Venue, symbol: "BTCUSDT", timestamp, localTimestamp: timestamp + 80, price, quantity: 1, quoteVolume: price, side: "buy" as const, marketType: "perpetual" as const };
}

describe("multi-timeframe panes", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(T0);
    created.length = 0;
  });
  afterEach(() => jest.useRealTimers());

  it("share one adapter, build candles on their own interval, and survive each other's teardown", () => {
    const panes = (["1m", "5m"] as const).map((tf) => {
      const store = createTerminalStore();
      const manager = new MarketDataManager(store, { history: false });
      manager.subscribe("binance-futures", "BTCUSDT", "perpetual", tf, 10, 3, ["binance-futures"]);
      return { store, manager };
    });

    // One socket for both panes, and both start from its live state.
    expect(created).toHaveLength(1);
    expect(created[0].connect).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(60);
    for (const { store } of panes) expect(store.getState().connections["binance-futures"]?.status).toBe("live");

    // Seven minutes of prints, one every 30 s.
    for (let i = 0; i < 14; i++) {
      created[0].emit("trade", trade(90_000 + i * 10, T0 + i * 30_000));
      jest.advanceTimersByTime(60);
    }
    const [oneMinute, fiveMinute] = panes.map(({ store }) => store.getState());
    // 1m: 6 closed candles + the live one; 5m: 1 closed + the live one.
    expect(oneMinute.candles.length).toBe(6);
    expect(fiveMinute.candles.length).toBe(1);
    expect(fiveMinute.candles[0].volume).toBe(10);
    expect(oneMinute.currentCandle?.volume).toBe(2);

    // Closing the 1m pane keeps the shared adapter alive for the 5m pane.
    panes[0].manager.disconnect();
    expect(created[0].disconnect).not.toHaveBeenCalled();
    created[0].emit("trade", trade(90_500, T0 + 14 * 30_000));
    jest.advanceTimersByTime(60);
    expect(panes[1].store.getState().currentCandle?.volume).toBe(5);

    // The last pane leaving closes the socket.
    panes[1].manager.disconnect();
    expect(created[0].disconnect).toHaveBeenCalledTimes(1);
  });

  it("restores saved pane intervals only when they are valid", () => {
    expect(validTimeframes(["1m", "4h"])).toEqual(["1m", "4h", "15m", "1h"]);
    expect(validTimeframes(["1m", "2m"])).toBeNull();
    expect(validTimeframes("1m")).toBeNull();
    expect(validTimeframes([])).toBeNull();
  });
});
