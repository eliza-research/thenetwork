import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("ack-sounds-perfect", () => {
  test("ack-sounds-perfect", () => {
    expect(classify("Sounds perfect").kind).toBe("ack");
    expect(classify("Thanks so much").kind).toBe("ack");
  });
});
