import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("capital-view-missed-distinct-plans", () => {
  test("capital-view-missed-distinct-plans", () => {
    const entries = [{ id: "n1", category: "no_show", sign: 1, provenance: { forgiven: false, planId: "p1", counterparts: [], confirmedBy: [] } }, { id: "n2", category: "no_show", sign: 1, provenance: { forgiven: false, planId: "p1", counterparts: [], confirmedBy: [] } }] as never; expect(whatYouBuilt(entries, { includeMisses: true })).toContain("one plan was missed");
    const entries2 = [{ id: "n1", category: "no_show", sign: 1, provenance: { forgiven: false, planId: "p1", counterparts: [], confirmedBy: [] } }, { id: "n2", category: "no_show", sign: 1, provenance: { forgiven: false, planId: "p2", counterparts: [], confirmedBy: [] } }] as never; expect(whatYouBuilt(entries2, { includeMisses: true })).toContain("2 plans were missed");
  });
});
