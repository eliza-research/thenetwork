import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-baby-story", () => {
  test("cap-view-plural-baby-story", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "baby"), entry("e2", "baby")])).toContain("2 babies");
    expect(whatYouBuilt([entry("e3", "story"), entry("e4", "story")])).toContain("2 stories");
    expect(whatYouBuilt([entry("e5", "Baby"), entry("e6", "Baby")])).toContain("2 Babies");
    expect(whatYouBuilt([entry("e7", "baby")])).toContain("a baby");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
