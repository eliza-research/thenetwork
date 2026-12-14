import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("people-who-wants-to-hang-out", () => {
  test("people-who-wants-to-hang-out", () => {
    expect(classify("Who wants to hang out").kind).toBe("people_request");
    expect(classify("Anyone up for coffee?").kind).toBe("people_request");
  });
});
