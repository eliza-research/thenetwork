import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-boring-cliquey", () => {
  test("sim-feedback-boring-cliquey", () => {
    expect(feedbackReading("boring evening")).toEqual({ sentiment: "negative", again: false }); expect(feedbackReading("cliquey table")).toEqual({ sentiment: "negative", again: false }); expect(feedbackReading("unwelcoming host")).toEqual({ sentiment: "negative", again: false });
    expect(feedbackReading("terrible evening")).toEqual({ sentiment: "negative", again: false }); expect(feedbackReading("it was fine")).toEqual({ sentiment: "neutral", again: false });
    expect(feedbackReading("not boring at all, had fun")).toEqual({ sentiment: "positive", again: false });
    expect(feedbackReading("wasn't boring, loved it")).toEqual({ sentiment: "positive", again: false });
    expect(feedbackReading("not cliquey at all, easy to talk")).toEqual({ sentiment: "positive", again: false });
    expect(feedbackReading("boring but not cliquey")).toEqual({ sentiment: "negative", again: false });
  });
});
