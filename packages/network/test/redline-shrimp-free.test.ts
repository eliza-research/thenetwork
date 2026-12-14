import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-shrimp-free", () => {
  test("redline-shrimp-free", () => {
    expect(extractRedLineTags("Shrimp-free please")).toContain("severe_allergen");
    expect(extractRedLineTags("I have a shrimp allergy")).toContain("severe_allergen");
  });
});
