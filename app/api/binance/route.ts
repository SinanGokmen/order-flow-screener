// Binance public REST calls relayed through the app's own server.
//
// Browsers on some networks receive Binance REST responses without CORS
// headers, which silently broke open interest, the deep book, funding info,
// liquidation history and prior-session levels. The WebSocket feeds are not
// affected. This relay forwards a strict allowlist of public, unauthenticated
// endpoints and query parameters; nothing else is reachable through it.
//
//   GET /api/binance?path=fapi/v1/klines&symbol=BTCUSDT&interval=5m&limit=500

import type { NextRequest } from "next/server";
import { resolveBinanceUpstream } from "@/lib/adapters/binanceRest";

export async function GET(request: NextRequest) {
  const upstream = resolveBinanceUpstream(request.nextUrl.searchParams);
  if (!upstream) return Response.json({ error: "Unsupported request" }, { status: 400 });
  try {
    const response = await fetch(upstream, { cache: "no-store", signal: AbortSignal.timeout(8_000) });
    const headers: Record<string, string> = { "content-type": "application/json", "cache-control": "no-store" };
    // Request-weight usage, so callers paging through history can slow down
    // before Binance starts refusing (429) or banning the IP (418).
    const weight = response.headers.get("x-mbx-used-weight-1m");
    if (weight) headers["x-mbx-used-weight-1m"] = weight;
    const retryAfter = response.headers.get("retry-after");
    if (retryAfter) headers["retry-after"] = retryAfter;
    return new Response(await response.text(), { status: response.status, headers });
  } catch {
    return Response.json({ error: "Binance is unreachable" }, { status: 502 });
  }
}
