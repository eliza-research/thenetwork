import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-shellfish-free-please", () => {
  test("redline-shellfish-free-please", () => {
    expect(extractRedLineTags("Shellfish-free please")).toContain("severe_allergen");
    expect(extractRedLineTags("I have a shellfish allergy")).toContain("severe_allergen");
  });
});
