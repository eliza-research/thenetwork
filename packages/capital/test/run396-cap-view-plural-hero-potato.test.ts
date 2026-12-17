import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-hero-potato", () => {
  test("cap-view-plural-hero-potato", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "hero"), entry("e2", "hero")])).toContain("2 heroes");
    expect(whatYouBuilt([entry("e3", "potato"), entry("e4", "potato")])).toContain("2 potatoes");
    expect(whatYouBuilt([entry("e5", "Hero"), entry("e6", "Hero")])).toContain("2 Heroes");
    expect(whatYouBuilt([entry("e7", "hero")])).toContain("a hero");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
