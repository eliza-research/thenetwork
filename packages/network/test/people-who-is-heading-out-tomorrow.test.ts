import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("people-who-is-heading-out-tomorrow", () => {
  test("people-who-is-heading-out-tomorrow", () => {
    expect(classify("Who is heading out tomorrow").kind).toBe("people_request");
    expect(classify("Anyone up for coffee?").kind).toBe("people_request");
  });
});
