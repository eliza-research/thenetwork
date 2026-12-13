import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("people-anybody-up-for-coffee", () => {
  test("people-anybody-up-for-coffee", () => {
    expect(classify("Anybody up for coffee?").kind).toBe("people_request");
    expect(classify("Anyone up for coffee?").kind).toBe("people_request");
  });
});
