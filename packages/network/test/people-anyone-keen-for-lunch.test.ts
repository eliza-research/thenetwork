import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("people-anyone-keen-for-lunch", () => {
  test("people-anyone-keen-for-lunch", () => {
    expect(classify("Anyone keen for lunch").kind).toBe("people_request");
    expect(classify("Anyone up for coffee?").kind).toBe("people_request");
  });
});
