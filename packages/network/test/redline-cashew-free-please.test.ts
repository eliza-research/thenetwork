import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-cashew-free-please", () => {
  test("redline-cashew-free-please", () => {
    expect(extractRedLineTags("Cashew-free please")).toContain("severe_allergen");
    expect(extractRedLineTags("I have a cashew allergy")).toContain("severe_allergen");
  });
});
