import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-almond-free-please", () => {
  test("redline-almond-free-please", () => {
    expect(extractRedLineTags("Almond-free please")).toContain("severe_allergen");
    expect(extractRedLineTags("I have an almond allergy")).toContain("severe_allergen");
  });
});
