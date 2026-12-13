import { describe, expect, test } from "vitest";
import { buildStandardScreeningQuestions } from "../src/externalEvents.ts";
const label = (interest: string) => buildStandardScreeningQuestions(interest)[1]!.label;
describe("buildStandardScreeningQuestions interest stems", () => {
  test("gerund interests pick their action phrase", () => {
    expect(label("hiking")).toContain("explore or try");
    expect(label("cooking")).toContain("make, taste, or chat about");
    expect(label("reading")).toContain("explore or discuss");
    expect(label("photography")).toContain("explore or discuss");
  });
  test("controls: an unknown interest stays generic", () => {
    expect(label("astrology")).toContain("explore or chat about");
  });
});
