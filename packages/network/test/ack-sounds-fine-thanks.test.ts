import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("ack-sounds-fine-thanks", () => {
  test("ack-sounds-fine-thanks", () => {
    expect(classify("Sounds fine thanks").kind).toBe("ack");
    expect(classify("Thanks so much").kind).toBe("ack");
  });
});
