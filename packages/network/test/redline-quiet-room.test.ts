import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-quiet-room", () => {
  test("redline-quiet-room", () => {
    expect(extractRedLineTags("Quiet room please")).toContain("low_noise");
    expect(extractRedLineTags("Low noise please")).toContain("low_noise");
  });
});
