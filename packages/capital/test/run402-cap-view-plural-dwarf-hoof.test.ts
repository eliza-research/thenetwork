import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-dwarf-hoof", () => {
  test("cap-view-plural-dwarf-hoof", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "dwarf"), entry("e2", "dwarf")])).toContain("2 dwarves");
    expect(whatYouBuilt([entry("e3", "hoof"), entry("e4", "hoof")])).toContain("2 hooves");
    expect(whatYouBuilt([entry("e5", "Dwarf"), entry("e6", "Dwarf")])).toContain("2 Dwarves");
    expect(whatYouBuilt([entry("e7", "dwarf")])).toContain("a dwarf");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
