import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-walnut-free-please", () => {
  test("redline-walnut-free-please", () => {
    expect(extractRedLineTags("Walnut-free please")).toContain("severe_allergen");
    expect(extractRedLineTags("I have a walnut allergy")).toContain("severe_allergen");
  });
});
