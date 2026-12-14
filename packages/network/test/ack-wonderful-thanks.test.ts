import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("ack-wonderful-thanks", () => {
  test("ack-wonderful-thanks", () => {
    expect(classify("Wonderful thanks").kind).toBe("ack");
    expect(classify("Thanks so much").kind).toBe("ack");
  });
});
