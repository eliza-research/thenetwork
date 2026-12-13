import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("people-anybody-down-to-meet", () => {
  test("people-anybody-down-to-meet", () => {
    expect(classify("Anybody down to meet this week?").kind).toBe("people_request");
    expect(classify("Anyone up for coffee?").kind).toBe("people_request");
  });
});
