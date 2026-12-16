import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-blast-excluded", () => {
  test("sim-feedback-blast-excluded", () => {
    { expect(feedbackReading("had a blast")).toEqual({ sentiment: "positive", again: true }); expect(feedbackReading("felt excluded all night")).toEqual({ sentiment: "negative", again: false }); expect(feedbackReading("too loud and too crowded")).toEqual({ sentiment: "negative", again: false }); expect(feedbackReading("pretty good overall")).toEqual({ sentiment: "positive", again: false }); }
    { expect(feedbackReading("great, clicked")).toEqual({ sentiment: "positive", again: true }); expect(feedbackReading("it was fine")).toEqual({ sentiment: "neutral", again: false }); }
  });
});
