import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-fish-free", () => {
  test("redline-fish-free", () => {
    expect(extractRedLineTags("Fish-free please")).toContain("severe_allergen");
    expect(extractRedLineTags("I have a fish allergy")).toContain("severe_allergen");
  });
});
