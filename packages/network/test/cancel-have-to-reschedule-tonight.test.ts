import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("cancel-have-to-reschedule-tonight", () => {
  test("cancel-have-to-reschedule-tonight", () => {
    expect(classify("Have to reschedule tonight").kind).toBe("cancel");
    expect(classify("I can't come").kind).toBe("cancel");
  });
});
