import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-he-kept-checking-his-phone", () => {
  test("feedback-he-kept-checking-his-phone", () => {
    expect(feedbackOf("He kept checking his phone").sentiment).toBe("negative");
    expect(feedbackOf("It was awkward").sentiment).toBe("negative");
  });
});
