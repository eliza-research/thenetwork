import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-aircraft-offspring", () => {
  test("cap-view-plural-aircraft-offspring", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "aircraft"), entry("e2", "aircraft")])).toContain("2 aircraft");
    expect(whatYouBuilt([entry("e3", "offspring"), entry("e4", "offspring")])).toContain("2 offspring");
    expect(whatYouBuilt([entry("e5", "Aircraft"), entry("e6", "Aircraft")])).toContain("2 Aircraft");
    expect(whatYouBuilt([entry("e7", "aircraft")])).toContain("an aircraft");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
