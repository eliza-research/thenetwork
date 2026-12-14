import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-she-checked-her-phone-constantly", () => {
  test("feedback-she-checked-her-phone-constantly", () => {
    expect(feedbackOf("She checked her phone constantly").sentiment).toBe("negative");
    expect(feedbackOf("It was awkward").sentiment).toBe("negative");
  });
});
