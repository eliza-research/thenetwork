import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-no-peanuts", () => {
  test("redline-no-peanuts", () => {
    expect(extractRedLineTags("No peanuts please")).toContain("severe_allergen");
    expect(extractRedLineTags("I have a peanut allergy")).toContain("severe_allergen");
  });
});
