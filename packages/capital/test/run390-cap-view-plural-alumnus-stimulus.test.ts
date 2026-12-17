import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-alumnus-stimulus", () => {
  test("cap-view-plural-alumnus-stimulus", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "alumnus"), entry("e2", "alumnus")])).toContain("2 alumni");
    expect(whatYouBuilt([entry("e3", "stimulus"), entry("e4", "stimulus")])).toContain("2 stimuli");
    expect(whatYouBuilt([entry("e5", "Alumnus"), entry("e6", "Alumnus")])).toContain("2 Alumni");
    expect(whatYouBuilt([entry("e7", "alumnus")])).toContain("an alumnus");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
