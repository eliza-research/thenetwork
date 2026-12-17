import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-bison-moose", () => {
  test("cap-view-plural-bison-moose", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "bison"), entry("e2", "bison")])).toContain("2 bison");
    expect(whatYouBuilt([entry("e3", "moose"), entry("e4", "moose")])).toContain("2 moose");
    expect(whatYouBuilt([entry("e5", "Bison"), entry("e6", "Bison")])).toContain("2 Bison");
    expect(whatYouBuilt([entry("e7", "bison")])).toContain("a bison");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
