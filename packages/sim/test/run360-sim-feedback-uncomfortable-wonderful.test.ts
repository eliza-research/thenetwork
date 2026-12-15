import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-uncomfortable-wonderful", () => {
  test("sim-feedback-uncomfortable-wonderful", () => {
    { expect(feedbackReading("felt uncomfortable and unsafe")).toEqual({ sentiment: "negative", again: false }); expect(feedbackReading("ghosted after coffee")).toEqual({ sentiment: "negative", again: false }); expect(feedbackReading("wonderful, would repeat")).toEqual({ sentiment: "positive", again: true }); expect(feedbackReading("delightful people")).toEqual({ sentiment: "positive", again: false }); }
    { expect(feedbackReading("great, clicked")).toEqual({ sentiment: "positive", again: true }); expect(feedbackReading("it was fine")).toEqual({ sentiment: "neutral", again: false }); }
  });
});
