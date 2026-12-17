import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-larva-antenna", () => {
  test("cap-view-plural-larva-antenna", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "larva"), entry("e2", "larva")])).toContain("2 larvae");
    expect(whatYouBuilt([entry("e3", "antenna"), entry("e4", "antenna")])).toContain("2 antennae");
    expect(whatYouBuilt([entry("e5", "Larva"), entry("e6", "Larva")])).toContain("2 Larvae");
    expect(whatYouBuilt([entry("e7", "larva")])).toContain("a larva");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
