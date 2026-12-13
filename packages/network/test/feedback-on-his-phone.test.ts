import { describe, expect, test } from "vitest";
import { classify, consentOf, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback on his phone", () => {
  test("feedback on his phone", () => {
    expect(feedbackOf("He was on his phone the whole time").sentiment).toBe("negative");
    expect(feedbackOf("No chemistry").sentiment).toBe("negative");
  });
});
