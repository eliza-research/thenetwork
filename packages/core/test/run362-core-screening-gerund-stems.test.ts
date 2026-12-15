import { describe, expect, test } from "vitest";
import { buildStandardScreeningQuestions } from "../src/externalEvents.ts";

describe("core-screening-gerund-stems", () => {
  test("core-screening-gerund-stems", () => {
    { expect(buildStandardScreeningQuestions("knitting")[1]!.label).toContain("explore or discuss"); expect(buildStandardScreeningQuestions("baking")[1]!.label).toContain("make, taste"); expect(buildStandardScreeningQuestions("hiking")[1]!.label).toContain("explore or try"); expect(buildStandardScreeningQuestions("reading")[1]!.label).toContain("explore or discuss"); expect(buildStandardScreeningQuestions("swimming")[1]!.label).toContain("explore or try"); }
    { expect(buildStandardScreeningQuestions("chess")[1]!.label).toContain("play or chat about"); expect(buildStandardScreeningQuestions("astrology")[1]!.label).toContain("explore or chat about"); }
  });
});
