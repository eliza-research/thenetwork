import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("people-anyone-down-to-meet", () => {
  test("people-anyone-down-to-meet", () => {
    expect(classify("Anyone down to meet this week?").kind).toBe("people_request");
    expect(classify("Anyone up for coffee?").kind).toBe("people_request");
  });
});
