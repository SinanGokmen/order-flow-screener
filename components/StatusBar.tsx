"use client";

import React, { useEffect, useState } from "react";
import { useSessionStore } from "@/lib/session/SessionContext";
import { formatDuration, VENUE_LABEL } from "@/lib/format";

// ─── Status bar ──────────────────────────────────────────────────
// Feed health per venue, data lag, session age and a UTC clock.

function useNow(intervalMs = 1000) {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    tick();
    const id = setInterval(tick, intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

export default function StatusBar() {
  const connections = useSessionStore((s) => s.connections);
  const selectedVenues = useSessionStore((s) => s.selectedVenues);
  const marketType = useSessionStore((s) => s.marketType);
  const session = useSessionStore((s) => s.session);
  const candles = useSessionStore((s) => s.candles.length);
  const now = useNow();
  const replay = useSessionStore((s) => s.replay);
  const latency = useSessionStore((s) => s.latency);

  const venues = marketType === "forex" ? (["finnhub-forex"] as const) : selectedVenues;
  const live = venues.filter((v) => connections[v]?.status === "live").length;
  // Median and p99 of the slowest venue over the last 1000 prints; the last
  // print's lag is only a fallback until enough samples exist.
  const p50 = latency?.worstTradeP50 ?? session?.lastTradeLagMs ?? null;
  const p99 = latency?.worstTradeP99 ?? null;
  const tone = (ms: number | null) => (ms === null ? "" : ms < 250 ? "tone-buy" : ms < 1000 ? "tone-warn" : "tone-sell");
  const ms = (v: number) => `${Math.max(0, v).toFixed(0)}`;
  const latencyTitle = latency
    ? [
        "Exchange time → received here (includes clock offset), last 1000 updates:",
        ...venues.flatMap((v) => {
          const t = latency.trade[v];
          const b = latency.book[v];
          const name = VENUE_LABEL[v] ?? v;
          return [
            t ? `${name} trades  p50 ${ms(t.p50)} ms · p99 ${ms(t.p99)} ms · max ${ms(t.max)} ms` : null,
            b ? `${name} book    p50 ${ms(b.p50)} ms · p99 ${ms(b.p99)} ms` : null,
          ].filter(Boolean) as string[];
        }),
      ].join("\n")
    : "Exchange timestamp to local receive time for the latest print (includes clock skew)";

  return (
    <footer className="statusbar">
      <div className="statusbar-feeds">
        {replay && (
          <span className="feed" title="The live feed is disconnected while a recording plays back">
            <span className="status-dot stale" />
            Replaying recorded data · live feed paused
          </span>
        )}
        {!replay && venues.map((venue) => {
          const conn = connections[venue];
          const status = conn?.status ?? "connecting";
          return (
            <span
              key={venue}
              className="feed"
              title={`${VENUE_LABEL[venue] ?? venue}: ${status}${conn?.error ? ` — ${conn.error}` : ""}${conn?.reconnectAttempts ? ` · ${conn.reconnectAttempts} reconnects` : ""}`}
            >
              <span className={`status-dot ${status}`} />
              {VENUE_LABEL[venue] ?? venue}
              <em>{conn?.stateFlag ?? status}</em>
            </span>
          );
        })}
        {!replay && venues.length > 1 && <strong>{live}/{venues.length} live</strong>}
      </div>
      <div className="statusbar-meta">
        <span title={latencyTitle}>
          Feed lag <b className={tone(p50)}>{p50 === null ? "—" : `${ms(p50)} ms`}</b>
          {p99 !== null && <> · p99 <b className={tone(p99)}>{ms(p99)} ms</b></>}
        </span>
        <span>Session <b>{session && now ? formatDuration(now - session.startTime) : "—"}</b></span>
        <span>Candles <b>{candles + (session ? 1 : 0)}</b></span>
        <span className="statusbar-clock">
          {now ? new Date(now).toISOString().slice(11, 19) : "--:--:--"} <small>UTC</small>
        </span>
      </div>
    </footer>
  );
}
