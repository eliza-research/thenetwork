import { describe, expect, it } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("feedbackReading never again", () => {
  it("reads refusal-to-repeat as negative and keeps genuine again positive", () => {
    expect(feedbackReading("great venue but never again")).toEqual({ sentiment: "negative", again: false });
    expect(feedbackReading("nice people, wouldn't do it again")).toEqual({ sentiment: "negative", again: false });
    expect(feedbackReading("great, would do it again")).toEqual({ sentiment: "positive", again: true });
  });
});
