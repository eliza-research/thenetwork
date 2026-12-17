import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-deer-fish", () => {
  test("cap-view-plural-deer-fish", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "deer"), entry("e2", "deer")])).toContain("2 deer");
    expect(whatYouBuilt([entry("e3", "fish"), entry("e4", "fish")])).toContain("2 fish");
    expect(whatYouBuilt([entry("e5", "Deer"), entry("e6", "Deer")])).toContain("2 Deer");
    expect(whatYouBuilt([entry("e7", "deer")])).toContain("a deer");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
