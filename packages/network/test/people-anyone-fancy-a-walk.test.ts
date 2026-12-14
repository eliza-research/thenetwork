import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("people-anyone-fancy-a-walk", () => {
  test("people-anyone-fancy-a-walk", () => {
    expect(classify("Anyone fancy a walk").kind).toBe("people_request");
    expect(classify("Anyone up for coffee?").kind).toBe("people_request");
  });
});
