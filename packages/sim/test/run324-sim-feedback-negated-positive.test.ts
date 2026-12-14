import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-negated-positive", () => {
  test("sim-feedback-negated-positive", () => {
    expect(feedbackReading("It was not fun at all")).toEqual({ sentiment: "negative", again: false });
    expect(feedbackReading("Wasn't great, honestly")).toEqual({ sentiment: "negative", again: false });
    expect(feedbackReading("Great fun, would do it again")).toEqual({ sentiment: "positive", again: true });
  });
});
