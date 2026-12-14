import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("cancel-will-not-attend-this-evening", () => {
  test("cancel-will-not-attend-this-evening", () => {
    expect(classify("Will not attend this evening").kind).toBe("cancel");
    expect(classify("I can't come").kind).toBe("cancel");
  });
});
