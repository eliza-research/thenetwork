import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply no-issue and good-for-me yeses", () => {
  for (const text of ["no issue", "no issues", "not an issue", "not an issue for me", "no issue at all", "good for me"]) {
    test(`"${text}" reads as a yes, like "no problem" and "works for me"`, () => {
      expect(parseReply(text).answer).toBe("yes");
    });
  }
  for (const text of ["not good for me", "isn't good for me", "it's not good for me", "not really good for me"]) {
    test(`"${text}" reads as a no: the negation refuses the yes phrase inside it`, () => {
      expect(parseReply(text).answer).toBe("no");
    });
  }
  test("bare fragments stay unsure", () => {
    expect(parseReply("issue").answer).toBe("unsure");
    expect(parseReply("good").answer).toBe("unsure");
    expect(parseReply("good for you").answer).toBe("unsure");
    expect(parseReply("no problem").answer).toBe("yes");
    expect(parseReply("works for me").answer).toBe("yes");
  });
});
