import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-louse-dormouse", () => {
  test("cap-view-plural-louse-dormouse", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "louse"), entry("e2", "louse")])).toContain("2 lice");
    expect(whatYouBuilt([entry("e3", "dormouse"), entry("e4", "dormouse")])).toContain("2 dormice");
    expect(whatYouBuilt([entry("e5", "Louse"), entry("e6", "Louse")])).toContain("2 Lice");
    expect(whatYouBuilt([entry("e7", "louse")])).toContain("a louse");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
