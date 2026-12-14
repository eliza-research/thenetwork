import { describe, expect, test } from "vitest";
import { productionCloudDelegation } from "../src/cloud-delegation.ts";

describe("plat-cloud-exchange-blank-code", () => {
  test("plat-cloud-exchange-blank-code", async () => {
    let calls = 0; const cloud = productionCloudDelegation({ secret: "s".repeat(32), now: () => 1000, fetch: (async () => { calls++; return new Response("{}"); }) as never }); await expect(cloud.exchange("ntwrk" as never, "  ", "verifier")).resolves.toBeUndefined(); expect(calls).toBe(0);
    let calls2 = 0; const cloud2 = productionCloudDelegation({ secret: "s".repeat(32), now: () => 1000, fetch: (async () => { calls2++; return new Response(JSON.stringify({ ok: false }), { status: 403 }); }) as never }); await expect(cloud2.exchange("ntwrk" as never, "code", "verifier")).resolves.toBeUndefined(); expect(calls2).toBe(1);
  });
});
