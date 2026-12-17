import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-ox-gooseberry", () => {
  test("cap-view-plural-ox-gooseberry", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "ox"), entry("e2", "ox")])).toContain("2 oxen");
    expect(whatYouBuilt([entry("e3", "gooseberry"), entry("e4", "gooseberry")])).toContain("2 gooseberries");
    expect(whatYouBuilt([entry("e5", "Ox"), entry("e6", "Ox")])).toContain("2 Oxen");
    expect(whatYouBuilt([entry("e7", "ox")])).toContain("an ox");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
