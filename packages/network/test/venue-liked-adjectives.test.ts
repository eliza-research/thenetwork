import { describe, expect, test } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";

describe("venueFeedbackOf liked and disliked adjectives", () => {
  test("reads a lovely, charming, cute, fun, or beautiful place as liked", () => {
    expect(venueFeedbackOf("lovely place").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("charming place").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("the place was charming").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("cute cafe").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("fun place").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("the place was fun").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("beautiful restaurant").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("the place was lovely").venueSentiment).toBe("liked");
  });

  test("reads a dirty or gross place as disliked", () => {
    expect(venueFeedbackOf("dirty place").venueSentiment).toBe("disliked");
    expect(venueFeedbackOf("the place was dirty").venueSentiment).toBe("disliked");
    expect(venueFeedbackOf("gross bar").venueSentiment).toBe("disliked");
  });

  test("a negated or neutral place mention stays neutral", () => {
    expect(venueFeedbackOf("not a fun place").venueSentiment).toBe("neutral");
    expect(venueFeedbackOf("the place was fine").venueSentiment).toBe("neutral");
  });
});
