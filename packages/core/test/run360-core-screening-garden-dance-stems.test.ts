import { describe, expect, test } from "vitest";
import { buildStandardScreeningQuestions } from "../src/externalEvents.ts";

describe("core-screening-garden-dance-stems", () => {
  test("core-screening-garden-dance-stems", () => {
    { expect(buildStandardScreeningQuestions("gardening")[1]!.label).toContain("explore or try"); expect(buildStandardScreeningQuestions("dancing")[1]!.label).toContain("explore or try"); expect(buildStandardScreeningQuestions("fishing")[1]!.label).toContain("explore or try"); expect(buildStandardScreeningQuestions("gaming")[1]!.label).toContain("play or chat about"); expect(buildStandardScreeningQuestions("languages")[1]!.label).toContain("explore or discuss"); expect(buildStandardScreeningQuestions("meditation")[1]!.label).toContain("explore or discuss"); }
    { expect(buildStandardScreeningQuestions("chess")[1]!.label).toContain("play or chat about"); expect(buildStandardScreeningQuestions("astrology")[1]!.label).toContain("explore or chat about"); }
  });
});
