import { describe, expect, test } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";
describe("venueFeedbackOf go-back/perfect", () => {
  test("go-back and perfect-spot feedback is liked", () => {
    expect(venueFeedbackOf("i would go back there").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("the spot was perfect").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("would definitely return to that place").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("i wouldn't go back there").venueSentiment).toBe("disliked");
  });
});
