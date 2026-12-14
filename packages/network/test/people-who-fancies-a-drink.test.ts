import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("people-who-fancies-a-drink", () => {
  test("people-who-fancies-a-drink", () => {
    expect(classify("Who fancies a drink").kind).toBe("people_request");
    expect(classify("Anyone up for coffee?").kind).toBe("people_request");
  });
});
