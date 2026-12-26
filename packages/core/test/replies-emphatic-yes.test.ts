import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply emphatic yeses", () => {
  const yeses = ["you bet", "you bet!", "i'm so in", "im so in", "it's a date", "its a date", "it's a date then"];
  for (const text of yeses) {
    test(`"${text}" reads as a yes`, () => {
      expect(parseReply(text).answer, text).toBe("yes");
    });
  }

  test("bet as a wager and date as a noun are not yeses", () => {
    expect(parseReply("i bet he shows up").answer).not.toBe("yes");
    expect(parseReply("what's the date").answer).not.toBe("yes");
    expect(parseReply("so in").answer).not.toBe("yes");
  });

  test("a date noun continuation is not consent", () => {
    expect(parseReply("it's a date format").answer).not.toBe("yes");
    expect(parseReply("the form says it's a date field").answer).not.toBe("yes");
    expect(parseReply("it's a date then").answer).toBe("yes");
    expect(parseReply("it's a date, see you at seven").answer).toBe("yes");
  });

  test("neighbouring yeses keep their readings", () => {
    expect(parseReply("i'm in").answer).toBe("yes");
    expect(parseReply("bet").answer).toBe("yes");
  });
});
