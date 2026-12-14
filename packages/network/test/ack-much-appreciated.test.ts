import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("ack-much-appreciated", () => {
  test("ack-much-appreciated", () => {
    expect(classify("Much appreciated").kind).toBe("ack");
    expect(classify("Thanks so much").kind).toBe("ack");
  });
});
