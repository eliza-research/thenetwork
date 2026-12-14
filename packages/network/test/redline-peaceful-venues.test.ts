import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-peaceful-venues", () => {
  test("redline-peaceful-venues", () => {
    expect(extractRedLineTags("Peaceful venues please")).toContain("low_noise");
    expect(extractRedLineTags("Low noise please")).toContain("low_noise");
  });
});
