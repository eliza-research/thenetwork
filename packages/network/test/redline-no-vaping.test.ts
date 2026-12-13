import { describe, expect, test } from "vitest";
import { classify, consentOf, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline no vaping", () => {
  test("redline no vaping", () => {
    expect(extractRedLineTags("No vaping please")).toContain("smoke_free");
    expect(extractRedLineTags("No smoking please")).toContain("smoke_free");
  });
});
