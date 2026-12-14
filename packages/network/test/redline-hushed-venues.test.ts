import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-hushed-venues", () => {
  test("redline-hushed-venues", () => {
    expect(extractRedLineTags("Hushed venues please")).toContain("low_noise");
    expect(extractRedLineTags("Low noise please")).toContain("low_noise");
  });
});
