import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-no-shellfish", () => {
  test("redline-no-shellfish", () => {
    expect(extractRedLineTags("No shellfish please")).toContain("severe_allergen");
    expect(extractRedLineTags("I have a shellfish allergy")).toContain("severe_allergen");
  });
});
