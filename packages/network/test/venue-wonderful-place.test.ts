import { describe, expect, test } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";

describe("venue wonderful place", () => {
  test("wonderful and fantastic places are liked venue feedback", () => {
    expect(venueFeedbackOf("Wonderful place").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("The place was fantastic").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("Loved the place").venueSentiment).toBe("liked");
  });
});
