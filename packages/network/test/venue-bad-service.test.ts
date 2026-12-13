import { describe, expect, test } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";

describe("venue bad service", () => {
  test("terrible service and rude staff are disliked venue feedback", () => {
    expect(venueFeedbackOf("The service was terrible").venueSentiment).toBe("disliked");
    expect(venueFeedbackOf("The staff were rude").venueSentiment).toBe("disliked");
    expect(venueFeedbackOf("Loved the place").venueSentiment).toBe("liked");
  });
});
