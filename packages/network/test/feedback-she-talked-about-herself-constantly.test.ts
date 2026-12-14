import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-she-talked-about-herself-constantly", () => {
  test("feedback-she-talked-about-herself-constantly", () => {
    expect(feedbackOf("She talked about herself constantly").sentiment).toBe("negative");
    expect(feedbackOf("It was awkward").sentiment).toBe("negative");
  });
});
