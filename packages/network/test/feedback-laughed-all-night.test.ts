import { describe, expect, test } from "vitest";
import { classify, consentOf, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback laughed all night", () => {
  test("feedback laughed all night", () => {
    expect(feedbackOf("We laughed all night").sentiment).toBe("positive");
    expect(feedbackOf("We laughed a lot").sentiment).toBe("positive");
    expect(feedbackOf("It was great").sentiment).toBe("positive");
  });
});
