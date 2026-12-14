import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-coconut-free-please", () => {
  test("redline-coconut-free-please", () => {
    expect(extractRedLineTags("Coconut-free please")).toContain("severe_allergen");
    expect(extractRedLineTags("I have a peanut allergy")).toContain("severe_allergen");
  });
});
