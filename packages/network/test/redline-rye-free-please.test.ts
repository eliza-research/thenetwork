import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-rye-free-please", () => {
  test("redline-rye-free-please", () => {
    expect(extractRedLineTags("Rye-free please")).toContain("severe_allergen");
    expect(extractRedLineTags("I have a rye allergy")).toContain("severe_allergen");
  });
});
