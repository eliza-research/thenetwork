import { describe, expect, test } from "vitest";
import { classify, consentOf, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("consent wouldnt miss it", () => {
  test("consent wouldnt miss it", () => {
    expect(consentOf("Wouldn't miss it").answer).toBe("yes");
    expect(consentOf("Can't wait").answer).toBe("yes");
  });
});
