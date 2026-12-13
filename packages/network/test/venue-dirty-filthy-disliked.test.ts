import { describe, expect, test } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";

describe("venueFeedbackOf dirty/filthy", () => {
  test("a dirty or filthy place is disliked like a bad place", () => {
    expect(venueFeedbackOf("the place was bad").venueSentiment).toBe("disliked");
    expect(venueFeedbackOf("the place was dirty").venueSentiment).toBe("disliked");
    expect(venueFeedbackOf("the venue was filthy").venueSentiment).toBe("disliked");
  });
  test("negated and clean mentions are not disliked", () => {
    expect(venueFeedbackOf("the place wasn't dirty").venueSentiment).not.toBe("disliked");
    expect(venueFeedbackOf("the place was clean").venueSentiment).not.toBe("disliked");
  });
});
