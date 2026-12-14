import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-dairy-free-please", () => {
  test("redline-dairy-free-please", () => {
    expect(extractRedLineTags("Dairy-free please")).toContain("severe_allergen");
    expect(extractRedLineTags("I have a dairy allergy")).toContain("severe_allergen");
  });
});
