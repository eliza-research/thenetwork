import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-egg-free-please", () => {
  test("redline-egg-free-please", () => {
    expect(extractRedLineTags("Egg-free please")).toContain("severe_allergen");
    expect(extractRedLineTags("I have an egg allergy")).toContain("severe_allergen");
  });
});
