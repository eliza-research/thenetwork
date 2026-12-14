import { describe, expect, it } from "vitest";
import { MarketingEventHub } from "../src/sse.ts";

describe("MarketingEventHub non-finite options", () => {
  it("a NaN client cap does not make the hub unlimited", async () => {
    const hub = new MarketingEventHub({ maxClients: Number.NaN, keepaliveMs: Number.NaN });
    const responses: Response[] = [];
    for (let i = 0; i < 70; i++) responses.push(hub.createStreamResponse());
    expect(responses.some(r => r.status === 503)).toBe(true);
    expect(hub.clientCount()).toBeLessThanOrEqual(64);
    for (const r of responses) await r.body?.cancel().catch(() => {});
  });
});
