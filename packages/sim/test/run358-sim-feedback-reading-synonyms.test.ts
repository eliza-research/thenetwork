import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-reading-synonyms", () => {
  test("sim-feedback-reading-synonyms", () => {
    { expect(feedbackReading("had a blast, lovely people")).toEqual({ sentiment: "positive", again: true }); expect(feedbackReading("stood me up, never arrived")).toEqual({ sentiment: "negative", again: false }); expect(feedbackReading("boring and awkward, no chemistry")).toEqual({ sentiment: "negative", again: false }); }
    { expect(feedbackReading("great, clicked")).toEqual({ sentiment: "positive", again: true }); expect(feedbackReading("it was fine")).toEqual({ sentiment: "neutral", again: false }); }
  });
});
