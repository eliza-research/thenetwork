import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-pine-nut-free-please", () => {
  test("redline-pine-nut-free-please", () => {
    expect(extractRedLineTags("Pine-nut-free please")).toContain("severe_allergen");
    expect(extractRedLineTags("I have a peanut allergy")).toContain("severe_allergen");
  });
});
