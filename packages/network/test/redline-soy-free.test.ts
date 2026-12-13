import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-soy-free", () => {
  test("redline-soy-free", () => {
    expect(extractRedLineTags("Soy-free please")).toContain("severe_allergen");
    expect(extractRedLineTags("I have a soy allergy")).toContain("severe_allergen");
  });
});
