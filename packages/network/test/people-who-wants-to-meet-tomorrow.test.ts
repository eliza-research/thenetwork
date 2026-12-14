import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("people-who-wants-to-meet-tomorrow", () => {
  test("people-who-wants-to-meet-tomorrow", () => {
    expect(classify("Who wants to meet tomorrow").kind).toBe("people_request");
    expect(classify("Anyone up for coffee?").kind).toBe("people_request");
  });
});
