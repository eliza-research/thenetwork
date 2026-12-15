import { describe, expect, test } from "vitest";
import { trajectoryExportAllowed } from "../src/trajectory/exporter.ts";

describe("core-exporter-unknown-source", () => {
  test("core-exporter-unknown-source", () => {
    { const base = { isMinor: false, adultOptIn: true, piiScrubbed: true, source: "first_party_adult_outcome", domain: "approved_adult_coordination_outcome" } as never; expect(trajectoryExportAllowed({ ...base, source: "bogus" } as never)).toBe(false); expect(trajectoryExportAllowed({ ...base, domain: "bogus" } as never)).toBe(false); }
    { const base = { isMinor: false, adultOptIn: true, piiScrubbed: true, source: "first_party_adult_outcome", domain: "approved_adult_coordination_outcome" } as never; expect(trajectoryExportAllowed(base)).toBe(true); }
  });
});
