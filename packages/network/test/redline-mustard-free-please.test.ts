import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-mustard-free-please", () => {
  test("redline-mustard-free-please", () => {
    expect(extractRedLineTags("Mustard-free please")).toContain("severe_allergen");
    expect(extractRedLineTags("I have a mustard allergy")).toContain("severe_allergen");
  });
});
