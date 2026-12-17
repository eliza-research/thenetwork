import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-swine-grouse", () => {
  test("cap-view-plural-swine-grouse", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "swine"), entry("e2", "swine")])).toContain("2 swine");
    expect(whatYouBuilt([entry("e3", "grouse"), entry("e4", "grouse")])).toContain("2 grouse");
    expect(whatYouBuilt([entry("e5", "Swine"), entry("e6", "Swine")])).toContain("2 Swine");
    expect(whatYouBuilt([entry("e7", "swine")])).toContain("a swine");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
