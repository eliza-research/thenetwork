import { describe, expect, test } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";

describe("venue no parking", () => {
  test("no parking and impossible parking are disliked venue feedback", () => {
    expect(venueFeedbackOf("There was no parking").venueSentiment).toBe("disliked");
    expect(venueFeedbackOf("Parking was impossible").venueSentiment).toBe("disliked");
    expect(venueFeedbackOf("Loved the place").venueSentiment).toBe("liked");
  });
});
