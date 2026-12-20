import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply sleep-on-it hedges", () => {
  const hedged = [
    "let me sleep on it",
    "i'll sleep on it",
    "sleep on it",
    "i'm torn",
    "torn between two",
  ];
  for (const text of hedged) {
    test(`"${text}" reads as unsure`, () => {
      expect(parseReply(text).answer, text).toBe("unsure");
    });
  }

  test("a decided yes stays a yes", () => {
    expect(parseReply("i decided, yes").answer).toBe("yes");
  });

  test("a hedge with a yes stays unsure", () => {
    expect(parseReply("i'm torn, but yes").answer).toBe("unsure");
  });
});
