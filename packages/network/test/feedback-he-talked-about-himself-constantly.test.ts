import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-he-talked-about-himself-constantly", () => {
  test("feedback-he-talked-about-himself-constantly", () => {
    expect(feedbackOf("He talked about himself constantly").sentiment).toBe("negative");
    expect(feedbackOf("It was awkward").sentiment).toBe("negative");
  });
});
