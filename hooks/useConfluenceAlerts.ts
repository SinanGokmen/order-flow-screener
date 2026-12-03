"use client";

import { useEffect } from "react";
import { useSessionStoreApi } from "@/lib/session/SessionContext";
import { useAlertStore } from "@/lib/store/alertStore";
import { useUIStore } from "@/lib/store/uiStore";
import { CONFLUENCE_LABEL, ConfluenceMonitor, scoreCandle } from "@/lib/engine/confluence";
import { TIMEFRAME_MS } from "@/lib/engine/orderFlowEngine";
import { formatPriceValue, priceDecimals } from "@/lib/format";
import { notify, playChime } from "@/lib/alerts/delivery";
import type { AlertEvent } from "@/lib/engine/alerts";

const CHECK_MS = 250;
let nextId = 0;

// ─── useConfluenceAlerts ─────────────────────────────────────────
// Scores each candle of this session when it closes and, when enough
// order-flow signals agree, marks it on the chart and raises a
// "confirmation" alert. Runs per session, so every multi-view pane confirms
// on its own interval.

export function useConfluenceAlerts(enabled = true) {
  const store = useSessionStoreApi();

  useEffect(() => {
    if (!enabled) return;
    const monitor = new ConfluenceMonitor();
    let sessionStart: number | null = null;
    let lastClosed = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const check = () => {
      timer = null;
      const s = store.getState();
      const start = s.session?.startTime ?? null;
      if (start !== sessionStart) {
        // New instrument, venue, interval or replay: start over.
        sessionStart = start;
        monitor.reset();
        lastClosed = 0;
      }
      // Score every candle that closed since the last check, oldest first
      // (history and backfill close many at once). Only fresh ones alert.
      const fresh = s.candles.filter((c) => c.openTime > lastClosed);
      if (!s.session || fresh.length === 0) return;
      lastClosed = fresh[fresh.length - 1].openTime;

      const { settings } = useAlertStore.getState();
      const cfg = settings.confluence;
      const ind = useUIStore.getState().indicators;
      const timeframeMs = TIMEFRAME_MS[s.timeframe];
      const now = s.replay ? s.marketClock : Date.now();
      for (const closed of fresh) {
        const index = s.candles.indexOf(closed);
        const result = scoreCandle(
          {
            candles: s.candles.slice(Math.max(0, index - cfg.lookback), index + 1),
            timeframeMs,
            micro: s.microEvents,
            bigTrades: s.bigTrades,
            liquidations: s.liquidations,
            vwap: closed.vwap ?? null,
            // The book is only known now, not at a past close.
            obi: closed === s.candles[s.candles.length - 1] && s.obiHistory.length ? s.currentOBI : null,
            imbalanceRatio: ind.imbalanceRatio,
            stackedLevels: ind.stackedLevels,
            imbalanceMode: ind.imbalanceMode,
            tickSize: s.tickSize,
            liquidationNotional: settings.liquidationNotional,
          },
          cfg
        );
        if (!result) continue;
        const dir = monitor.judge(result, cfg, timeframeMs);
        if (!dir || !settings.rules.confirmation) continue;

        const score = dir > 0 ? result.long : result.short;
        const reasons = result.reasons.filter((r) => r.dir === dir);
        s.addConfirmation({ openTime: closed.openTime, dir, score, reasons: reasons.map((r) => `${CONFLUENCE_LABEL[r.signal]}: ${r.text}`) });
        // A candle that closed more than one interval ago is history: mark it, don't ring.
        if (now - closed.closeTime > timeframeMs) continue;

        const decimals = priceDecimals(s.tickSize, closed.close);
        const label = dir > 0 ? "Long" : "Short";
        const event: AlertEvent = {
          id: `confirm-${++nextId}`,
          rule: "confirmation",
          time: now,
          title: `${label} confirmation ${s.timeframe} · score ${score}`,
          headline: `${label} confirmation · ${s.timeframe}`,
          figure: formatPriceValue(closed.close, decimals),
          body: reasons.map((r) => CONFLUENCE_LABEL[r.signal]).join(" · "),
          tone: dir > 0 ? "buy" : "sell",
        };
        const replay = s.replay !== null;
        useAlertStore.getState().push([{ ...event, symbol: s.symbol, replay }]);
        if (settings.sound) playChime(event.tone);
        if (settings.notifications && !replay) {
          notify(`${s.symbol} · ${event.title}`, reasons.map((r) => `${CONFLUENCE_LABEL[r.signal]}: ${r.text}`).join("\n"), `confirmation-${s.timeframe}`, settings.sound);
        }
      }
    };

    const unsubscribe = store.subscribe(() => {
      if (!timer) timer = setTimeout(check, CHECK_MS);
    });
    return () => {
      unsubscribe();
      if (timer) clearTimeout(timer);
    };
  }, [store, enabled]);
}
