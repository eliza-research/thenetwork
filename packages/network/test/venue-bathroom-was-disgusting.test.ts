import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-bathroom-was-disgusting", () => {
  test("venue-bathroom-was-disgusting", () => {
    expect(venueFeedbackOf("The bathroom was disgusting").venueSentiment).toBe("disliked");
    expect(venueFeedbackOf("The place was terrible").venueSentiment).toBe("disliked");
  });
});
