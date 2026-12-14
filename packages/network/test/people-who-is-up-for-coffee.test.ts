import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("people-who-is-up-for-coffee", () => {
  test("people-who-is-up-for-coffee", () => {
    expect(classify("Who is up for coffee").kind).toBe("people_request");
    expect(classify("Anyone up for coffee?").kind).toBe("people_request");
  });
});
