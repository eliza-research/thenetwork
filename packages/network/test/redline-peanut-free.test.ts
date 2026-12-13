import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-peanut-free", () => {
  test("redline-peanut-free", () => {
    expect(extractRedLineTags("Peanut-free please")).toContain("severe_allergen");
    expect(extractRedLineTags("I have a peanut allergy")).toContain("severe_allergen");
  });
});
