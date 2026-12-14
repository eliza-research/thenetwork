import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("ack-noted-thanks", () => {
  test("ack-noted-thanks", () => {
    expect(classify("Noted thanks").kind).toBe("ack");
    expect(classify("Thanks so much").kind).toBe("ack");
  });
});
