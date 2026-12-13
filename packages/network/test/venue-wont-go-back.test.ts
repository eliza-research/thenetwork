import { describe, expect, test } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";

describe("venueFeedbackOf go-back rejection", () => {
  test("won't / will not / not going back read as not interested", () => {
    expect(venueFeedbackOf("won't go back there").notInterested).toBe(true);
    expect(venueFeedbackOf("not going back").notInterested).toBe(true);
    expect(venueFeedbackOf("i will not go back to that place").notInterested).toBe(true);
    expect(venueFeedbackOf("never going back").notInterested).toBe(true);
  });
  test("going back happily is not a rejection", () => {
    expect(venueFeedbackOf("going back there tomorrow").notInterested).toBe(false);
    expect(venueFeedbackOf("can't wait to go back").notInterested).toBe(false);
  });
});
