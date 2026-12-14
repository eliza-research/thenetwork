import { describe, expect, test } from "vitest";
import { screenExternalRecommendation } from "../src/externalRecs.ts";

describe("core-external-rec-ttl-nan", () => {
  test("core-external-rec-ttl-nan", () => {
    const raw = { id: "r1", provider: "simulated", kind: "ExtPublicEvent", domain: "friendship", title: "Park picnic", summary: "A public picnic in the park", url: "https://example.test/picnic", ttlMs: Number.NaN } as never; const clock = { now: () => 1000 } as never; const r = screenExternalRecommendation(raw, "sf", clock); expect(r.ok).toBe(true); if (r.ok) expect(r.rec.expiresAt).toBe(1000 + 6 * 3600 * 1000);
    const ok = screenExternalRecommendation({ ...(raw as object), ttlMs: 120000 } as never, "sf", clock); expect(ok.ok).toBe(true); if (ok.ok) expect(ok.rec.expiresAt).toBe(121000);
  });
});
