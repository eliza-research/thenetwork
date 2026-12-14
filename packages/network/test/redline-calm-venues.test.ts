import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-calm-venues", () => {
  test("redline-calm-venues", () => {
    expect(extractRedLineTags("Calm venues please")).toContain("low_noise");
    expect(extractRedLineTags("Quiet venues please")).toContain("low_noise");
  });
});
