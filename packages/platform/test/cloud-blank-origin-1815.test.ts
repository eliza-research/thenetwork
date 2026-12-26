import { describe, expect, test } from "vitest";
import { productionCloudDelegation } from "../src/cloud-delegation.ts";

describe("cloud delegation origin", () => {
  test("a blank auth origin falls through to the delivery origin", async () => {
    const urls: string[] = [];
    const delegation = productionCloudDelegation({
      secret: "s".repeat(32),
      now: () => 1_700_000_000_000,
      env: {
        PLATFORM_ENV: "dev",
        NETWORK_CLOUD_AUTH_API_ORIGIN: "  ",
        NETWORK_CLOUD_DELIVERY_ORIGIN: "http://127.0.0.1:9999",
      },
      fetch: async (input: RequestInfo | URL) => {
        urls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        return new Response(JSON.stringify({ ok: false }), { status: 403, headers: { "content-type": "application/json" } });
      },
    });
    expect(await delegation.exchange("ntwrk", "code", "verifier")).toBeUndefined();
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain("http://127.0.0.1:9999/");
  });
});
