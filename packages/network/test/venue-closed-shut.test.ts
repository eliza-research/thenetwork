import { describe, expect, test } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";
describe("venueFeedbackOf permanently shut", () => {
  test("permanently shut reads as closed, regular hours do not", () => {
    expect(venueFeedbackOf("the place permanently shut").venueClosed).toBe(true);
    expect(venueFeedbackOf("it is permanently shut").venueClosed).toBe(true);
    expect(venueFeedbackOf("the place is closed").venueClosed).toBe(true);
    expect(venueFeedbackOf("the place is closed on Mondays").venueClosed).toBe(false);
  });
});
