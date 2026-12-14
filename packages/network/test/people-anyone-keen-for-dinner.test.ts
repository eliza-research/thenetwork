import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("people-anyone-keen-for-dinner", () => {
  test("people-anyone-keen-for-dinner", () => {
    expect(classify("Anyone keen for dinner").kind).toBe("people_request");
    expect(classify("Anyone up for coffee?").kind).toBe("people_request");
  });
});
