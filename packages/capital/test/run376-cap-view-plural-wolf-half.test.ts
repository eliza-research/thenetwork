import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-wolf-half", () => {
  test("cap-view-plural-wolf-half", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "wolf"), entry("e2", "wolf")])).toContain("2 wolves");
    expect(whatYouBuilt([entry("e3", "half"), entry("e4", "half")])).toContain("2 halves");
    expect(whatYouBuilt([entry("e5", "Wolf"), entry("e6", "Wolf")])).toContain("2 Wolves");
    expect(whatYouBuilt([entry("e7", "wolf")])).toContain("a wolf");
    const entry2 = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry2("x1", "API"), entry2("x2", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry2("x3", "New York"), entry2("x4", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry2("x5", "iPhone"), entry2("x6", "iPhone")])).toContain("2 iPhones");
    expect(whatYouBuilt([entry2("x7", "university")])).toContain("a university");
    expect(whatYouBuilt([entry2("x8", "apple")])).toContain("an apple");
  });
});
