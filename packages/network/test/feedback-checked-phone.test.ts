import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-checked-phone", () => {
  test("feedback-checked-phone", () => {
    expect(feedbackOf("He checked his phone all night").sentiment).toBe("negative");
    expect(feedbackOf("No chemistry").sentiment).toBe("negative");
  });
});
