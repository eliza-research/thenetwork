import { describe, expect, test } from "vitest";
import { buildSanitizedExternalQuery } from "../src/externalRecs.ts";
describe("buildSanitizedExternalQuery blank private slots", () => {
  test("blank neighborhood and blank private facts do not block a clean query", () => {
    const out = buildSanitizedExternalQuery({
      city: "nyc", domain: "friendship", kind: "ExtPublicEvent",
      candidateTags: ["interest:bouldering"], category: "jazz", isMinor: false,
      memberNeighborhood: "  ", privateFacts: [" "], excludedEmployers: ["  "],
    });
    expect(out.ok).toBe(true);
    const blocked = buildSanitizedExternalQuery({
      city: "nyc", domain: "business", kind: "ExtJobOrGig",
      candidateTags: ["skill:software_eng"], category: "acme_corp", isMinor: false,
      excludedEmployers: ["acme_corp"],
    });
    expect(blocked).toEqual({ ok: false, reason: "external_query_pii_blocked" });
  });
});
