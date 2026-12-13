import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-shellfish-free", () => {
  test("redline-shellfish-free", () => {
    expect(extractRedLineTags("Shellfish-free please")).toContain("severe_allergen");
    expect(extractRedLineTags("I have a shellfish allergy")).toContain("severe_allergen");
  });
});
