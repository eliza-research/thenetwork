import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-cactus-syllabus", () => {
  test("cap-view-plural-cactus-syllabus", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "cactus"), entry("e2", "cactus")])).toContain("2 cacti");
    expect(whatYouBuilt([entry("e3", "syllabus"), entry("e4", "syllabus")])).toContain("2 syllabi");
  });
});
