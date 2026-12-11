import { describe, expect, it } from "vitest";
import { handleBeaconAndDubRequest } from "../src/services/beacon.ts";
import type { ServiceContext } from "../src/http-helpers.ts";

function makeCtx(): ServiceContext {
  let n = 0;
  return {
    registry: {
      clock: { now: () => Date.UTC(2026, 11, 11) },
      nextId: (_state: unknown, prefix: string) => `${prefix}_${++n}`,
    },
    state: {
      sessionId: "test-session",
      dubLinks: new Map(),
      dubBySlug: new Map(),
      beaconEvents: [],
      livingWorld: { isEnabled: () => false },
    },
    chaos: {},
    webhooks: { dispatch: async () => [] },
    baseUrl: "http://mock.test",
  } as unknown as ServiceContext;
}

async function createLink(ctx: ServiceContext, key: string, url: string) {
  const req = new Request("http://mock.test/ops/dub/links", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url, key }),
  });
  const result = await handleBeaconAndDubRequest(ctx, req, new URL(req.url));
  if (!result) throw new Error("handler returned null");
  return result.response;
}

describe("Dub link creation", () => {
  it("refuses a second link with a key that is already taken instead of hijacking the shortlink", async () => {
    const ctx = makeCtx();
    const first = await createLink(ctx, "nyc-qr-1", "https://slop.date/first");
    expect(first.status).toBe(200);

    const second = await createLink(ctx, "nyc-qr-1", "https://evil.example/second");
    expect(second.status).toBe(409);

    const goReq = new Request("http://mock.test/go/nyc-qr-1");
    const go = await handleBeaconAndDubRequest(ctx, goReq, new URL(goReq.url));
    expect(go?.response.status).toBe(302);
    expect(go?.response.headers.get("location")).toBe("https://slop.date/first");
  });
});
