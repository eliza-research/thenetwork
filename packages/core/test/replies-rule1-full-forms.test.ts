import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply full-form yes idioms", () => {
  const yeses = [
    "without a doubt",
    "without any doubt",
    "without doubt",
    "without a doubt!",
    "yes, without a doubt",
    "i do not mind",
    "do not mind",
    "i do not mind at all",
    "i wouldn't mind",
    "i would not mind",
    "wouldn't mind",
  ];
  for (const text of yeses) {
    test(`"${text}" reads as a yes, like its contracted twin`, () => {
      expect(parseReply(text).answer).toBe("yes");
    });
  }
  test("contracted twins that already read as yes stay yes", () => {
    expect(parseReply("no doubt").answer).toBe("yes");
    expect(parseReply("i don't mind").answer).toBe("yes");
    expect(parseReply("don't mind").answer).toBe("yes");
  });
  test("nearby non-yeses are unchanged", () => {
    expect(parseReply("i doubt it").answer).toBe("no");
    expect(parseReply("doubt it").answer).toBe("no");
    expect(parseReply("i have doubts").answer).toBe("unsure");
    expect(parseReply("i mind").answer).toBe("unsure");
    expect(parseReply("i do mind").answer).toBe("unsure");
    expect(parseReply("never mind").answer).toBe("unsure");
  });
});
