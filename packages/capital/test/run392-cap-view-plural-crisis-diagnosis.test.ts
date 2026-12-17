import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-crisis-diagnosis", () => {
  test("cap-view-plural-crisis-diagnosis", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "crisis"), entry("e2", "crisis")])).toContain("2 crises");
    expect(whatYouBuilt([entry("e3", "diagnosis"), entry("e4", "diagnosis")])).toContain("2 diagnoses");
    expect(whatYouBuilt([entry("e5", "Crisis"), entry("e6", "Crisis")])).toContain("2 Crises");
    expect(whatYouBuilt([entry("e7", "crisis")])).toContain("a crisis");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
