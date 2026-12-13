import { describe, expect, test } from "vitest";
import { extractCofounderDetails } from "../src/classify.ts";
describe("extractCofounderDetails gaps", () => {
  test("case", () => {
    expect(extractCofounderDetails("I am a data scientist, weeknights only, pre-seed"))
      .toMatchObject({ role: "technical", commitment: "nights_and_weekends", stage: "idea" });
    expect(extractCofounderDetails("I am a designer, full time, launched"))
      .toMatchObject({ role: "design", commitment: "full_time", stage: "launched" });
  });
});
