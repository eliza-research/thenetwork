import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-dreadful-hostile", () => {
  test("sim-feedback-dreadful-hostile", () => {
    expect(feedbackReading("dreadful evening")).toEqual({ sentiment: "negative", again: false }); expect(feedbackReading("hostile table")).toEqual({ sentiment: "negative", again: false }); expect(feedbackReading("dismissive host")).toEqual({ sentiment: "negative", again: false });
    expect(feedbackReading("terrible evening")).toEqual({ sentiment: "negative", again: false }); expect(feedbackReading("it was fine")).toEqual({ sentiment: "neutral", again: false });
  });
});
