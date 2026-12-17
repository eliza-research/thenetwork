import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-erratum-addendum", () => {
  test("cap-view-plural-erratum-addendum", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "erratum"), entry("e2", "erratum")])).toContain("2 errata");
    expect(whatYouBuilt([entry("e3", "addendum"), entry("e4", "addendum")])).toContain("2 addenda");
    expect(whatYouBuilt([entry("e5", "Erratum"), entry("e6", "Erratum")])).toContain("2 Errata");
    expect(whatYouBuilt([entry("e7", "erratum")])).toContain("an erratum");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
