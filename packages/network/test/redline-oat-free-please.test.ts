import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-oat-free-please", () => {
  test("redline-oat-free-please", () => {
    expect(extractRedLineTags("Oat-free please")).toContain("severe_allergen");
    expect(extractRedLineTags("I have an oat allergy")).toContain("severe_allergen");
  });
});
