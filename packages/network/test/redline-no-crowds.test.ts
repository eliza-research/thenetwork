import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-no-crowds", () => {
  test("redline-no-crowds", () => {
    expect(extractRedLineTags("No crowds please")).toContain("low_noise");
    expect(extractRedLineTags("Quiet places only")).toContain("low_noise");
  });
});
