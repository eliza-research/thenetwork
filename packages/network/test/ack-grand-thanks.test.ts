import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("ack-grand-thanks", () => {
  test("ack-grand-thanks", () => {
    expect(classify("Grand thanks").kind).toBe("ack");
    expect(classify("Thanks so much").kind).toBe("ack");
  });
});
