import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-pecan-free-please", () => {
  test("redline-pecan-free-please", () => {
    expect(extractRedLineTags("Pecan-free please")).toContain("severe_allergen");
    expect(extractRedLineTags("I have a pecan allergy")).toContain("severe_allergen");
  });
});
