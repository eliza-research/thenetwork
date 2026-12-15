import { describe, expect, test } from "vitest";
import { buildStandardScreeningQuestions } from "../src/externalEvents.ts";

describe("core-screening-gerund-interest", () => {
  test("core-screening-gerund-interest", () => {
    { expect(buildStandardScreeningQuestions("hiking")[1]!.label).toContain("explore or try"); expect(buildStandardScreeningQuestions("cooking")[1]!.label).toContain("make, taste"); expect(buildStandardScreeningQuestions("reading")[1]!.label).toContain("explore or discuss"); expect(buildStandardScreeningQuestions("photography")[1]!.label).toContain("explore or discuss"); }
    { expect(buildStandardScreeningQuestions("chess")[1]!.label).toContain("play or chat about"); expect(buildStandardScreeningQuestions("astrology")[1]!.label).toContain("explore or chat about"); }
  });
});
