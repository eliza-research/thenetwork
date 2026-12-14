import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("ack-copy-that-thanks", () => {
  test("ack-copy-that-thanks", () => {
    expect(classify("Copy that thanks").kind).toBe("ack");
    expect(classify("Thanks so much").kind).toBe("ack");
  });
});
