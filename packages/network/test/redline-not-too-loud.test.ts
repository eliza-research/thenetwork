import { describe, expect, test } from "vitest";
import { classify, consentOf, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline not too loud", () => {
  test("redline not too loud", () => {
    expect(extractRedLineTags("Somewhere not too loud")).toContain("low_noise");
    expect(extractRedLineTags("Nothing loud please")).toContain("low_noise");
  });
});
