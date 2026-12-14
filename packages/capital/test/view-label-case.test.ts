import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

const entry = (id: string, label: string) => ({
  id, member: "m1", t: 0, category: "organizing", sign: 1, amount: 1, base: 1, multiplier: 1,
  provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized a plan", label },
}) as never;

describe("whatYouBuilt label aggregation", () => {
  test("case and whitespace variants count as one label", () => {
    const text = whatYouBuilt([entry("e1", "Dinner"), entry("e2", "dinner"), entry("e3", " dinner ")]);
    expect(text).toContain("3 Dinners");
    expect(text).not.toContain("a Dinner");
  });
  test("distinct labels stay separate", () => {
    const text = whatYouBuilt([entry("e1", "dinner"), entry("e2", "hike")]);
    expect(text).toContain("a dinner and a hike");
  });
});
