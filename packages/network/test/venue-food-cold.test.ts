import { describe, expect, test } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";

describe("venue food cold", () => {
  test("cold food and filthy bathroom are disliked venue feedback", () => {
    expect(venueFeedbackOf("The food was cold").venueSentiment).toBe("disliked");
    expect(venueFeedbackOf("The bathroom was filthy").venueSentiment).toBe("disliked");
    expect(venueFeedbackOf("Loved the place").venueSentiment).toBe("liked");
  });
});
