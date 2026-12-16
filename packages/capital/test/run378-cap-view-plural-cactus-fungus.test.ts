import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-cactus-fungus", () => {
  test("cap-view-plural-cactus-fungus", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "cactus"), entry("e2", "cactus")])).toContain("2 cacti");
    expect(whatYouBuilt([entry("e3", "fungus"), entry("e4", "fungus")])).toContain("2 fungi");
    expect(whatYouBuilt([entry("e5", "Cactus"), entry("e6", "Cactus")])).toContain("2 Cacti");
    expect(whatYouBuilt([entry("e7", "cactus")])).toContain("a cactus");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
