import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("people-anyone-in-town", () => {
  test("people-anyone-in-town", () => {
    expect(classify("Anyone in town").kind).toBe("people_request");
    expect(classify("Anyone up for coffee?").kind).toBe("people_request");
  });
});
