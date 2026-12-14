import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-veggie-options", () => {
  test("redline-veggie-options", () => {
    expect(extractRedLineTags("Veggie options please")).toContain("vegetarian");
    expect(extractRedLineTags("No meat please")).toContain("vegetarian");
  });
});
