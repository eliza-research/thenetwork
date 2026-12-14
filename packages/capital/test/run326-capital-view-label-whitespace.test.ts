import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("capital-view-label-whitespace", () => {
  test("capital-view-label-whitespace", () => {
    const entry = (id: string, label: string) => ({ id, member: "m1", t: 0, category: "organizing", sign: 1, amount: 1, base: 1, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never; const text = whatYouBuilt([entry("e1", "dinner  club"), entry("e2", "dinner club")]); expect(text).toContain("2 dinner clubs");
    const entry2 = (id: string, label: string) => ({ id, member: "m1", t: 0, category: "organizing", sign: 1, amount: 1, base: 1, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never; expect(whatYouBuilt([entry2("e1", "dinner"), entry2("e2", "hike")])).toContain("a dinner and a hike");
  });
});
