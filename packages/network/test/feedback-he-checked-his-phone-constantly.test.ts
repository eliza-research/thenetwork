import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-he-checked-his-phone-constantly", () => {
  test("feedback-he-checked-his-phone-constantly", () => {
    expect(feedbackOf("He checked his phone constantly").sentiment).toBe("negative");
    expect(feedbackOf("It was awkward").sentiment).toBe("negative");
  });
});
