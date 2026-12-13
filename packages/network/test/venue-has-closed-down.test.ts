import { describe, expect, test } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";

describe("venueFeedbackOf closed-down forms", () => {
  test("has closed down and bare closed down read as closed", () => {
    expect(venueFeedbackOf("the place has closed down").venueClosed).toBe(true);
    expect(venueFeedbackOf("it closed down").venueClosed).toBe(true);
    expect(venueFeedbackOf("the place is closed").venueClosed).toBe(true);
  });
  test("a regular-hours schedule still does not read as closed", () => {
    expect(venueFeedbackOf("closed on mondays").venueClosed).toBe(false);
    expect(venueFeedbackOf("closed down on mondays").venueClosed).toBe(false);
  });
});
