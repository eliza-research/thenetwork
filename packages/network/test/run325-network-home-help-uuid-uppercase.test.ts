import { describe, expect, test } from "vitest";
import { BoundedHomeHelpConsent } from "../src/bounded-home-help-consent.ts";

describe("network-home-help-uuid-uppercase", () => {
  test("network-home-help-uuid-uppercase", async () => {
    let calls = 0; const tx = (async () => { calls++; return []; }) as never; const consent = new BoundedHomeHelpConsent({ currentApproval: async () => undefined } as never, async () => true, () => 1000); await expect(consent.stage(tx, { app: "ntwrk", id: "AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE", revision: 1 })).resolves.toBe(false); expect(calls).toBeGreaterThan(0);
    calls = 0; await expect(consent.stage(tx, { app: "ntwrk", id: "not-a-uuid", revision: 1 })).resolves.toBe(false); expect(calls).toBe(0);
  });
});
