import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("people-anyone-keen-for-coffee", () => {
  test("people-anyone-keen-for-coffee", () => {
    expect(classify("Anyone keen for coffee").kind).toBe("people_request");
    expect(classify("Anyone up for coffee?").kind).toBe("people_request");
  });
});
