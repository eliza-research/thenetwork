import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("people-anyone-joining-tomorrow", () => {
  test("people-anyone-joining-tomorrow", () => {
    expect(classify("Anyone joining tomorrow").kind).toBe("people_request");
    expect(classify("Anyone up for coffee?").kind).toBe("people_request");
  });
});
