import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("people-who-is-heading-out-tonight", () => {
  test("people-who-is-heading-out-tonight", () => {
    expect(classify("Who is heading out tonight").kind).toBe("people_request");
    expect(classify("Anyone up for coffee?").kind).toBe("people_request");
  });
});
