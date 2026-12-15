import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-man-woman", () => {
  test("cap-view-plural-man-woman", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "woman"), entry("e2", "woman")])).toContain("2 women");
    expect(whatYouBuilt([entry("e3", "man"), entry("e4", "man")])).toContain("2 men");
    expect(whatYouBuilt([entry("e5", "dinner"), entry("e6", "dinner")])).toContain("2 dinners");
  });
});
