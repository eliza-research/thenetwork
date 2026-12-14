import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

const entry = (id: string, label: string) => ({
  id, member: "m1", t: 0, category: "organizing", sign: 1, amount: 1, base: 1, multiplier: 1,
  provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized a plan", label },
}) as never;

describe("whatYouBuilt label inner whitespace", () => {
  test("inner whitespace variants count as one label", () => {
    const text = whatYouBuilt([entry("e1", "book club"), entry("e2", "book  club"), entry("e3", "book\tclub"), entry("e4", "book\u00A0club")]);
    expect(text).toContain("4 book clubs");
    expect(text).not.toContain("a book club");
  });
  test("distinct labels stay separate", () => {
    const text = whatYouBuilt([entry("e1", "book club"), entry("e2", "dinner party")]);
    expect(text).toContain("a book club");
    expect(text).toContain("a dinner party");
  });
});
