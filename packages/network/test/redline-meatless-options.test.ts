import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-meatless-options", () => {
  test("redline-meatless-options", () => {
    expect(extractRedLineTags("Meatless options please")).toContain("vegetarian");
    expect(extractRedLineTags("No meat please")).toContain("vegetarian");
  });
});
