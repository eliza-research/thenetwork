import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply no from me", () => {
  for (const text of ["no from me", "that's a no from me", "it's a no from me", "gonna be a no from me", "thats a no from me"]) {
    test(`"${text}" reads as a no, like "that's a no"`, () => {
      expect(parseReply(text).answer).toBe("no");
    });
  }
  test("third-person and neighbouring forms are unchanged", () => {
    expect(parseReply("that's a no from him").answer).toBe("unsure");
    expect(parseReply("no from mexico").answer).toBe("unsure");
    expect(parseReply("no from me?").answer).toBe("unsure");
    expect(parseReply("that's a yes from me").answer).toBe("yes");
    expect(parseReply("that's a no").answer).toBe("no");
    expect(parseReply("hard no").answer).toBe("no");
  });
});
