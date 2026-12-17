import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-curriculum-memorandum", () => {
  test("cap-view-plural-curriculum-memorandum", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "curriculum"), entry("e2", "curriculum")])).toContain("2 curricula");
    expect(whatYouBuilt([entry("e3", "memorandum"), entry("e4", "memorandum")])).toContain("2 memoranda");
    expect(whatYouBuilt([entry("e5", "Curriculum"), entry("e6", "Curriculum")])).toContain("2 Curricula");
    expect(whatYouBuilt([entry("e7", "curriculum")])).toContain("a curriculum");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
    expect(whatYouBuilt([entry("e14", "stratum"), entry("e15", "stratum")])).toContain("2 strata");
    expect(whatYouBuilt([entry("e16", "bacterium"), entry("e17", "bacterium")])).toContain("2 bacteria");
  });
});
