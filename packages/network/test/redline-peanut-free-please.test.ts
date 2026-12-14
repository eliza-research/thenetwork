import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-peanut-free-please", () => {
  test("redline-peanut-free-please", () => {
    expect(extractRedLineTags("Peanut-free please")).toContain("severe_allergen");
    expect(extractRedLineTags("I have a peanut allergy")).toContain("severe_allergen");
  });
});
