import { describe, expect, it } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";

describe("venue closed regular hours", () => {
  it("does not read plural-weekday hours as closed", () => {
    expect(venueFeedbackOf("the place is closed on Mondays").venueClosed).toBe(false);
    expect(venueFeedbackOf("cafe closed Sundays, otherwise great").venueClosed).toBe(false);
    expect(venueFeedbackOf("the place is closed").venueClosed).toBe(true);
    expect(venueFeedbackOf("it's closed for renovations").venueClosed).toBe(true);
  });
});
