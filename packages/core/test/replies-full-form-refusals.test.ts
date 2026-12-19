import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply full-form refusal twins", () => {
  for (const text of ["i am out", "im out", "not at all", "not ever", "i think not"]) {
    test(`"${text}" reads as a no, like its contracted twin`, () => {
      expect(parseReply(text).answer).toBe("no");
    });
  }
  test("hedged neighbours stay unsure", () => {
    expect(parseReply("not at all sure").answer).toBe("unsure");
    expect(parseReply("i'm not at all sure").answer).toBe("unsure");
    expect(parseReply("i think not sure").answer).toBe("unsure");
    expect(parseReply("not sure").answer).toBe("unsure");
    expect(parseReply("i think so").answer).toBe("yes");
    expect(parseReply("i'm out").answer).toBe("no");
  });
});
