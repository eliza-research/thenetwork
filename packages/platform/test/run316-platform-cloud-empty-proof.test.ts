import { describe, expect, test } from "vitest";
import { productionCloudDelegation } from "../src/cloud-delegation.ts";

describe("platform-cloud-empty-proof", () => {
  test("platform-cloud-empty-proof", () => {
    // With a stubbed exchange returning proof "ensd_", exchange() must resolve undefined.
    const d = productionCloudDelegation({ secret: "x".repeat(40), now: () => 0, fetch: (async () => new Response(JSON.stringify({ identity: {}, proof: "ensd_" }), { status: 200 })) as never });
    await expect(d.exchange("slop" as never, "code", "verifier")).resolves.toBeUndefined();
  });
});
