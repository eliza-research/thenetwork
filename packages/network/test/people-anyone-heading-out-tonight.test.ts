import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("people-anyone-heading-out-tonight", () => {
  test("people-anyone-heading-out-tonight", () => {
    expect(classify("Anyone heading out tonight").kind).toBe("people_request");
    expect(classify("Anyone up for coffee?").kind).toBe("people_request");
  });
});
