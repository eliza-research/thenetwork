import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-dairy-free", () => {
  test("redline-dairy-free", () => {
    expect(extractRedLineTags("Dairy-free please")).toContain("severe_allergen");
    expect(extractRedLineTags("I have a dairy allergy")).toContain("severe_allergen");
  });
});
