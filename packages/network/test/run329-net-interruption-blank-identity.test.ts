import { describe, expect, test } from "vitest";
import { interruptionFeedbackCode, interruptionSampleBucket } from "../src/interruption-feedback.ts";

describe("net-interruption-blank-identity", () => {
  test("net-interruption-blank-identity", () => {
    expect(() => interruptionFeedbackCode("", "", "")).toThrow(); expect(() => interruptionSampleBucket("ntwrk", "  ", "opp1")).toThrow();
    expect(interruptionFeedbackCode("ntwrk", "m1", "opp1")).toMatch(/^[a-p]{16}$/);
  });
});
