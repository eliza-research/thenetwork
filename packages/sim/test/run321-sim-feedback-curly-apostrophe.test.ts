import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-curly-apostrophe", () => {
  test("sim-feedback-curly-apostrophe", () => {
    expect(feedbackReading("Couldn\u2019t make it, sorry")).toBeUndefined();
    expect(feedbackReading("couldn't make it")).toBeUndefined();
    expect(feedbackReading("It was great")).toEqual({ sentiment: "positive", again: false });
  });
});
