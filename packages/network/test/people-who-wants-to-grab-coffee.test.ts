import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("people-who-wants-to-grab-coffee", () => {
  test("people-who-wants-to-grab-coffee", () => {
    expect(classify("Who wants to grab coffee").kind).toBe("people_request");
    expect(classify("Anyone up for coffee?").kind).toBe("people_request");
  });
});
