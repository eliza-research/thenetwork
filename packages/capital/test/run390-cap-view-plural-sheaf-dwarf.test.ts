import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-sheaf-dwarf", () => {
  test("cap-view-plural-sheaf-dwarf", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "sheaf"), entry("e2", "sheaf")])).toContain("2 sheaves");
    expect(whatYouBuilt([entry("e3", "dwarf"), entry("e4", "dwarf")])).toContain("2 dwarves");
    expect(whatYouBuilt([entry("e5", "Sheaf"), entry("e6", "Sheaf")])).toContain("2 Sheaves");
    expect(whatYouBuilt([entry("e7", "sheaf")])).toContain("a sheaf");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
