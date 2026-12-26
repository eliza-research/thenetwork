import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply skip refusals", () => {
  const refused = [
    "i'll skip",
    "gonna skip",
    "skip this one",
    "skip it",
    "i have to skip this one",
    "not happening",
    "not my cup of tea",
    "not my jam",
  ];
  for (const text of refused) {
    test(`"${text}" reads as a refusal`, () => {
      expect(parseReply(text).answer, text).toBe("no");
    });
  }

  test("skip and jam outside a refusal are not refusals", () => {
    expect(parseReply("skip the line and come in").answer).not.toBe("no");
    expect(parseReply("what's happening").answer).not.toBe("no");
    expect(parseReply("that's my jam").answer).not.toBe("no");
  });

  test("the pass twins keep their readings", () => {
    expect(parseReply("i'll pass").answer).toBe("no");
    expect(parseReply("not my thing").answer).toBe("no");
  });
});
