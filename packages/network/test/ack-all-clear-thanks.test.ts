import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("ack-all-clear-thanks", () => {
  test("ack-all-clear-thanks", () => {
    expect(classify("All clear thanks").kind).toBe("ack");
    expect(classify("Thanks so much").kind).toBe("ack");
  });
});
