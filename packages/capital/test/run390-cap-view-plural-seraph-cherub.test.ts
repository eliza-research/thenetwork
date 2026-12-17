import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-seraph-cherub", () => {
  test("cap-view-plural-seraph-cherub", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "seraph"), entry("e2", "seraph")])).toContain("2 seraphim");
    expect(whatYouBuilt([entry("e3", "cherub"), entry("e4", "cherub")])).toContain("2 cherubim");
    expect(whatYouBuilt([entry("e5", "Seraph"), entry("e6", "Seraph")])).toContain("2 Seraphim");
    expect(whatYouBuilt([entry("e7", "seraph")])).toContain("a seraph");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
