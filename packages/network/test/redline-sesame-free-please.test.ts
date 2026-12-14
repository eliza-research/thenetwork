import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-sesame-free-please", () => {
  test("redline-sesame-free-please", () => {
    expect(extractRedLineTags("Sesame-free please")).toContain("severe_allergen");
    expect(extractRedLineTags("I have a sesame allergy")).toContain("severe_allergen");
  });
});
