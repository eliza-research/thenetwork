import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-soy-free-please", () => {
  test("redline-soy-free-please", () => {
    expect(extractRedLineTags("Soy-free please")).toContain("severe_allergen");
    expect(extractRedLineTags("I have a soy allergy")).toContain("severe_allergen");
  });
});
