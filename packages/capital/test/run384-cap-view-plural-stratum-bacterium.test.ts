import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-stratum-bacterium", () => {
  test("cap-view-plural-stratum-bacterium", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "stratum"), entry("e2", "stratum")])).toContain("2 strata");
    expect(whatYouBuilt([entry("e3", "bacterium"), entry("e4", "bacterium")])).toContain("2 bacteria");
    expect(whatYouBuilt([entry("e5", "Stratum"), entry("e6", "Stratum")])).toContain("2 Strata");
    expect(whatYouBuilt([entry("e7", "stratum")])).toContain("a stratum");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
    expect(whatYouBuilt([entry("e14", "curriculum"), entry("e15", "curriculum")])).toContain("2 curricula");
    expect(whatYouBuilt([entry("e16", "memorandum"), entry("e17", "memorandum")])).toContain("2 memoranda");
  });
});
