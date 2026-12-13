import { describe, expect, test } from "vitest";
import { buildStandardScreeningQuestions } from "../src/externalEvents.ts";
describe("buildStandardScreeningQuestions interest cleaning", () => {
  test("extra spaces and trailing punctuation do not leak into the label", () => {
    const qs = buildStandardScreeningQuestions("  board   games. ");
    expect(qs[1]?.label).toContain("around board games, or");
    expect(qs[1]?.label).not.toContain("games.,");
    expect(buildStandardScreeningQuestions("jazz")[1]?.label).toContain("around jazz, or");
  });
});
