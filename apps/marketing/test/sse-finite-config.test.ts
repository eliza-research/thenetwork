import { describe, expect, test } from "vitest";
import { MarketingEventHub } from "../src/sse.ts";

// A non-finite option (Number(...) of a mistyped config value) used to slip through
// Math.max: NaN maxClients never caps connections, and a NaN/Infinity keepalive
// makes setInterval fire about every millisecond.
describe("MarketingEventHub non-finite options", () => {
  test("NaN maxClients still caps at the default 64 clients", async () => {
    const hub = new MarketingEventHub({ maxClients: Number.NaN, keepaliveMs: 60_000 });
    const responses: Response[] = [];
    for (let i = 0; i < 64; i++) responses.push(hub.createStreamResponse());
    expect(responses.every((r) => r.status === 200)).toBe(true);
    expect(hub.createStreamResponse().status).toBe(503);
    hub.closeAll();
    await Promise.all(responses.map((r) => r.body?.cancel().catch(() => {})));
  });

  test("finite limits keep their clamps", async () => {
    const hub = new MarketingEventHub({ maxClients: 1, keepaliveMs: 60_000 });
    const first = hub.createStreamResponse();
    expect(first.status).toBe(200);
    expect(hub.createStreamResponse().status).toBe(503);
    hub.closeAll();
    await first.body?.cancel().catch(() => {});
  });
});
