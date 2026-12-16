import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-engaging-lively", () => {
  test("sim-feedback-engaging-lively", () => {
    expect(feedbackReading("engaging conversation")).toEqual({ sentiment: "positive", again: false }); expect(feedbackReading("lively table")).toEqual({ sentiment: "positive", again: false });
    expect(feedbackReading("great, clicked")).toEqual({ sentiment: "positive", again: true }); expect(feedbackReading("it was fine")).toEqual({ sentiment: "neutral", again: false });
  });
});
