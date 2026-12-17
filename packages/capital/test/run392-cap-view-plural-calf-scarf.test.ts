import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-calf-scarf", () => {
  test("cap-view-plural-calf-scarf", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "calf"), entry("e2", "calf")])).toContain("2 calves");
    expect(whatYouBuilt([entry("e3", "scarf"), entry("e4", "scarf")])).toContain("2 scarves");
    expect(whatYouBuilt([entry("e5", "Calf"), entry("e6", "Calf")])).toContain("2 Calves");
    expect(whatYouBuilt([entry("e7", "calf")])).toContain("a calf");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
