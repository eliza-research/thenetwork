import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply sold and sign-up yeses", () => {
  const yeses = ["i'm sold", "im sold", "i am sold", "mark me down", "mark me down for friday", "put me down", "put me down for it", "done deal", "done deal!"];
  for (const text of yeses) {
    test(`"${text}" reads as a yes`, () => {
      expect(parseReply(text).answer, text).toBe("yes");
    });
  }

  test("sold as a transaction and deal as a noun are not yeses", () => {
    expect(parseReply("the tickets sold out").answer).not.toBe("yes");
    expect(parseReply("what's the deal").answer).not.toBe("yes");
    expect(parseReply("mark my words").answer).not.toBe("yes");
  });

  test("neighbouring yeses keep their readings", () => {
    expect(parseReply("count me in").answer).toBe("yes");
    expect(parseReply("deal").answer).toBe("yes");
  });
});
