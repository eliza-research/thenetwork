import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply attendance commitments", () => {
  const yeses = [
    "see you there",
    "see you then",
    "see you friday",
    "see you tomorrow",
    "see you tonight",
    "see you at 7pm",
    "i'll see you there",
    "i'll see you friday",
    "i'll come",
    "i'll go",
    "i'll come friday",
    "i'll go tomorrow",
    "i'll go friday",
    "i'll come at seven",
    "can make it",
    "can make it at seven",
    "can make it friday at 7pm",
    "will do",
    "you got it",
    "my pleasure",
    "yo voy",
    "yo voy el viernes",
    "voy a ir",
    "nos vemos",
    "nos vemos el viernes",
    "ahi nos vemos",
    "ahi estare",
    "ahi estare el viernes",
  ];
  for (const text of yeses) {
    test(`"${text}" reads as a yes, like "i'll be there"`, () => {
      expect(parseReply(text).answer).toBe("yes");
    });
  }

  test("commitments that already read as yes stay yes", () => {
    expect(parseReply("i'll be there").answer).toBe("yes");
    expect(parseReply("i can make it").answer).toBe("yes");
    expect(parseReply("i'm there").answer).toBe("yes");
  });

  test("someone else's availability and deferred answers are not the member's yes", () => {
    expect(parseReply("Sam can make it").answer).toBe("unsure");
    expect(parseReply("Sam can make it tomorrow").answer).toBe("unsure");
    expect(parseReply("I'll come back to you tomorrow").answer).toBe("unsure");
    expect(parseReply("I’ll go check my calendar").answer).toBe("unsure");
    expect(parseReply("I'll go check my calendar").answer).toBe("unsure");
  });

  test("negated, hoped-for and bare forms are not commitments", () => {
    expect(parseReply("can't make it").answer).toBe("no");
    expect(parseReply("i can't see you there").answer).toBe("no");
    expect(parseReply("hope to see you friday").answer).toBe("unsure");
    expect(parseReply("i hope to see you there").answer).toBe("unsure");
    expect(parseReply("i'll see").answer).toBe("unsure");
    expect(parseReply("i'll see you").answer).toBe("unsure");
    expect(parseReply("see you").answer).toBe("unsure");
    expect(parseReply("who can make it?").answer).toBe("unsure");
    expect(parseReply("i don't know if i can make it").answer).toBe("unsure");
    expect(parseReply("voy a ver").answer).toBe("unsure");
  });
});
