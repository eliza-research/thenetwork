import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-vegan-options", () => {
  test("redline-vegan-options", () => {
    expect(extractRedLineTags("Vegan options please")).toContain("vegetarian");
    expect(extractRedLineTags("No meat please")).toContain("vegetarian");
  });
});
