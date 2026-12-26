import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply fifty-fifty hedges", () => {
  const hedges = ["50/50", "i'm 50/50", "it's up in the air", "up in the air", "i need to think", "need to think about it"];
  for (const text of hedges) {
    test(`"${text}" reads as unsure`, () => {
      expect(parseReply(text).answer, text).toBe("unsure");
    });
  }

  test("a settled yes beside the hedge words still reads yes", () => {
    expect(parseReply("no need to think, i'm in").answer).toBe("yes");
    expect(parseReply("let me think").answer).toBe("unsure");
  });
});
