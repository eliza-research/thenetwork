import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-syllabus-focus", () => {
  test("cap-view-plural-syllabus-focus", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "syllabus"), entry("e2", "syllabus")])).toContain("2 syllabi");
    expect(whatYouBuilt([entry("e3", "focus"), entry("e4", "focus")])).toContain("2 foci");
    expect(whatYouBuilt([entry("e5", "Syllabus"), entry("e6", "Syllabus")])).toContain("2 Syllabi");
    expect(whatYouBuilt([entry("e7", "syllabus")])).toContain("a syllabus");
    expect(whatYouBuilt([entry("e8", "API"), entry("e9", "API")])).toContain("2 APIs");
    expect(whatYouBuilt([entry("e10", "New York"), entry("e11", "New York")])).toContain("2 New Yorks");
    expect(whatYouBuilt([entry("e12", "university")])).toContain("a university");
    expect(whatYouBuilt([entry("e13", "apple")])).toContain("an apple");
  });
});
