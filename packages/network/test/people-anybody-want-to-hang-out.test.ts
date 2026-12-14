import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("people-anybody-want-to-hang-out", () => {
  test("people-anybody-want-to-hang-out", () => {
    expect(classify("Anybody want to hang out").kind).toBe("people_request");
    expect(classify("Anyone up for coffee?").kind).toBe("people_request");
  });
});
