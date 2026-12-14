import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-plant-based-options", () => {
  test("redline-plant-based-options", () => {
    expect(extractRedLineTags("Plant-based options please")).toContain("vegetarian");
    expect(extractRedLineTags("No meat please")).toContain("vegetarian");
  });
});
