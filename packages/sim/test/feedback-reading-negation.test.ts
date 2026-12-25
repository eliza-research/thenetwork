import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("feedbackReading negation", () => {
  test("a negated positive reads negative, not as a positive keyword hit", () => {
    expect(feedbackReading("It wasn't great")).toEqual({ sentiment: "negative", again: false });
    expect(feedbackReading("He was not nice")).toEqual({ sentiment: "negative", again: false });
    expect(feedbackReading("No fun at all")).toEqual({ sentiment: "negative", again: false });
    expect(feedbackReading("Never again")).toEqual({ sentiment: "negative", again: false });
    expect(feedbackReading("It wasn’t amazing")).toEqual({ sentiment: "negative", again: false });
  });
  test("plain positives are unchanged", () => {
    expect(feedbackReading("Great, would meet again")).toEqual({ sentiment: "positive", again: true });
  });
});
