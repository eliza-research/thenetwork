import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("capital-view-label-trailing-punctuation", () => {
  test("capital-view-label-trailing-punctuation", () => {
    const mk = (id: string) => ({ id, member: "m", category: "organizing", sign: 1, t: 1000, provenance: { label: "dinner.", planId: id, counterparts: [], confirmedBy: [] } }); expect(whatYouBuilt([mk("1"), mk("2")] as never)).toContain("2 dinners"); expect(whatYouBuilt([mk("1"), mk("2")] as never)).not.toContain("dinner.s");
    const one = [{ id: "1", member: "m", category: "organizing", sign: 1, t: 1000, provenance: { label: "dinner", planId: "p1", counterparts: [], confirmedBy: [] } }]; expect(whatYouBuilt(one as never)).toContain("a dinner");
  });
});
