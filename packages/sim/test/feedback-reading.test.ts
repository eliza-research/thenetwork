import { describe, expect, it } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("feedbackReading", () => {
  it("does not read a negated repeat as positive feedback that wants to meet again", () => {
    expect(feedbackReading("I wouldn't do it again")).toEqual({ sentiment: "negative", again: false });
    expect(feedbackReading("Never again")).toEqual({ sentiment: "negative", again: false });
    expect(feedbackReading("I don't want to meet again")).toEqual({ sentiment: "negative", again: false });
  });

  it("does not read a negated positive as praise", () => {
    expect(feedbackReading("It wasn't fun")).toEqual({ sentiment: "negative", again: false });
    expect(feedbackReading("We didn't click")).toEqual({ sentiment: "negative", again: false });
    expect(feedbackReading("No fun at all")).toEqual({ sentiment: "negative", again: false });
  });

  it("keeps genuine praise and a genuine wish to meet again", () => {
    expect(feedbackReading("It was great, would meet again")).toEqual({ sentiment: "positive", again: true });
    expect(feedbackReading("Would do it again")).toEqual({ sentiment: "positive", again: true });
    expect(feedbackReading("Not only great, we clicked")).toEqual({ sentiment: "positive", again: true });
    expect(feedbackReading("No, it was fun")).toEqual({ sentiment: "positive", again: false });
  });

  it("keeps praise without setting wouldMeetAgain when the repeat is declined", () => {
    expect(feedbackReading("Great venue, but I wouldn't meet them again")).toEqual({ sentiment: "positive", again: false });
  });

  it("keeps the existing absence, negative and neutral readings", () => {
    expect(feedbackReading("I couldn't make it")).toBeUndefined();
    expect(feedbackReading("He never showed")).toEqual({ sentiment: "negative", again: false });
    expect(feedbackReading("It was fine")).toEqual({ sentiment: "neutral", again: false });
  });
});
