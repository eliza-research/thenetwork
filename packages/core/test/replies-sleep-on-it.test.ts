import { describe, expect, test } from "vitest";
import { parseReply, REPLY_LEXICON } from "../src/replies.ts";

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

  test("still deciding hedges in core like the network reader", () => {
    expect(parseReply("still deciding").answer).toBe("unsure");
    expect(parseReply("haven't decided yet").answer).toBe("unsure");
  });

  test("the lexicon hedge list carries the regex hedges", () => {
    for (const phrase of ["torn", "sleep on it", "still deciding", "haven't decided"]) {
      expect(REPLY_LEXICON.hedge, phrase).toContain(phrase);
    }
  });
});
