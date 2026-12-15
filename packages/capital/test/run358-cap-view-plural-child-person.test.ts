import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-child-person", () => {
  test("cap-view-plural-child-person", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "child"), entry("e2", "child")])).toContain("2 children");
    expect(whatYouBuilt([entry("e3", "person"), entry("e4", "person")])).toContain("2 people");
    expect(whatYouBuilt([entry("e5", "dinner"), entry("e6", "dinner")])).toContain("2 dinners");
  });
});
