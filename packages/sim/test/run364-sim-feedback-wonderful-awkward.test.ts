import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-wonderful-awkward", () => {
  test("sim-feedback-wonderful-awkward", () => {
    expect(feedbackReading("wonderful evening")).toEqual({ sentiment: "positive", again: false }); expect(feedbackReading("awkward and boring")).toEqual({ sentiment: "negative", again: false }); expect(feedbackReading("underwhelming overall")).toEqual({ sentiment: "negative", again: false }); expect(feedbackReading("delightful company")).toEqual({ sentiment: "positive", again: false });
    expect(feedbackReading("great, clicked")).toEqual({ sentiment: "positive", again: true }); expect(feedbackReading("it was fine")).toEqual({ sentiment: "neutral", again: false });
    expect(feedbackReading("not wonderful, honestly")).toEqual({ sentiment: "negative", again: false }); expect(feedbackReading("not delightful")).toEqual({ sentiment: "negative", again: false }); expect(feedbackReading("not awkward at all")).toEqual({ sentiment: "neutral", again: false }); expect(feedbackReading("splendid company")).toEqual({ sentiment: "positive", again: false }); expect(feedbackReading("not awkward, actually boring")).toEqual({ sentiment: "negative", again: false });
  });
});
