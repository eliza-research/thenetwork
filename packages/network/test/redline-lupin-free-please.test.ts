import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-lupin-free-please", () => {
  test("redline-lupin-free-please", () => {
    expect(extractRedLineTags("Lupin-free please")).toContain("severe_allergen");
    expect(extractRedLineTags("I have a lupin allergy")).toContain("severe_allergen");
  });
});
