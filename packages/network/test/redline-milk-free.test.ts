import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-milk-free", () => {
  test("redline-milk-free", () => {
    expect(extractRedLineTags("Milk-free please")).toContain("severe_allergen");
    expect(extractRedLineTags("I have a milk allergy")).toContain("severe_allergen");
  });
});
