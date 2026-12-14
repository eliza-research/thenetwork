import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-barley-free-please", () => {
  test("redline-barley-free-please", () => {
    expect(extractRedLineTags("Barley-free please")).toContain("severe_allergen");
    expect(extractRedLineTags("I have a barley allergy")).toContain("severe_allergen");
  });
});
