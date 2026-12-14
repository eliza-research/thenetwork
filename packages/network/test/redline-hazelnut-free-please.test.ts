import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-hazelnut-free-please", () => {
  test("redline-hazelnut-free-please", () => {
    expect(extractRedLineTags("Hazelnut-free please")).toContain("severe_allergen");
    expect(extractRedLineTags("I have a hazelnut allergy")).toContain("severe_allergen");
  });
});
