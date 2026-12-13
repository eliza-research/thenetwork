import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-quiet-please", () => {
  test("redline-quiet-please", () => {
    expect(extractRedLineTags("Quiet please")).toContain("low_noise");
    expect(extractRedLineTags("Quiet places only")).toContain("low_noise");
  });
});
