import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-welcoming-warm", () => {
  test("sim-feedback-welcoming-warm", () => {
    expect(feedbackReading("welcoming table")).toEqual({ sentiment: "positive", again: false }); expect(feedbackReading("warm conversation")).toEqual({ sentiment: "positive", again: false }); expect(feedbackReading("brilliant evening")).toEqual({ sentiment: "positive", again: false });
    expect(feedbackReading("great, clicked")).toEqual({ sentiment: "positive", again: true }); expect(feedbackReading("it was fine")).toEqual({ sentiment: "neutral", again: false });
    expect(feedbackReading("fantastic evening")).toEqual({ sentiment: "positive", again: false });
    expect(feedbackReading("unwelcoming host")).toEqual({ sentiment: "neutral", again: false });
    expect(feedbackReading("lukewarm conversation")).toEqual({ sentiment: "neutral", again: false });
  });
});
