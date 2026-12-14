import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

const entry = (id: string, label: string) => ({
  id, member: "m1", t: 0, category: "organizing", sign: 1, amount: 1, base: 1, multiplier: 1,
  provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized a plan", label },
}) as never;

describe("whatYouBuilt organizing label whitespace", () => {
  test("labels differing only in internal whitespace count as one", () => {
    const text = whatYouBuilt([
      entry("e1", "climbing  night"),
      entry("e2", "climbing\tnight"),
      entry("e3", " Climbing\nnight "),
    ]);
    expect(text).toContain("3 climbing nights");
    expect(text).not.toContain("  ");
  });
  test("distinct labels stay separate", () => {
    const text = whatYouBuilt([entry("e1", "book club"), entry("e2", "book  fair")]);
    expect(text).toContain("a book club and a book fair");
  });
});
