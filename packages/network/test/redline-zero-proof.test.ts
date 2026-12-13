import { describe, expect, test } from "vitest";
import { classify, consentOf, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline zero proof", () => {
  test("redline zero proof", () => {
    expect(extractRedLineTags("Zero-proof only please")).toContain("strict_sober");
    expect(extractRedLineTags("No alcohol please")).toContain("strict_sober");
  });
});
