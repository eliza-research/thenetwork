import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-no-nuts-please", () => {
  test("redline-no-nuts-please", () => {
    expect(extractRedLineTags("No nuts please")).toContain("severe_allergen");
    expect(extractRedLineTags("I have a nut allergy")).toContain("severe_allergen");
  });
});
