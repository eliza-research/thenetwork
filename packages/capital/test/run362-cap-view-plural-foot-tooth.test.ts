import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-foot-tooth", () => {
  test("cap-view-plural-foot-tooth", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "foot"), entry("e2", "foot")])).toContain("2 feet");
    expect(whatYouBuilt([entry("e3", "tooth"), entry("e4", "tooth")])).toContain("2 teeth");
    expect(whatYouBuilt([entry("e5", "dinner"), entry("e6", "dinner")])).toContain("2 dinners");
  });
});
