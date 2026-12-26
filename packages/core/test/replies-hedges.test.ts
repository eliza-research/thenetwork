import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply common hedges", () => {
  const hedges = [
    "no lo se",
    "no lo sé",
    "quien sabe",
    "a ver",
    "voy a ver",
    "who knows",
    "undecided",
    "on the fence",
    "still deciding",
    "i haven't decided",
    "haven't decided yet",
    "i need to check",
    "i have to check",
    "need to check my calendar",
    "let's see",
  ];
  for (const text of hedges) {
    test(`"${text}" reads as a hedge, like "idk"`, () => {
      const r = parseReply(text);
      expect(r.answer).toBe("unsure");
      expect(r.reason).toBe("hedge");
    });
  }

  test("a hedge before a yes does not book a hard yes", () => {
    expect(parseReply("no lo se, creo que si").answer).toBe("unsure");
    expect(parseReply("who knows, yes").answer).toBe("unsure");
    expect(parseReply("i need to check, friday works").answer).toBe("unsure");
  });

  test("literal see uses and definite replies are not hedges", () => {
    expect(parseReply("yes, let's see the movie").answer).toBe("yes");
    expect(parseReply("sí, vamos a ver la película").answer).toBe("yes");
    expect(parseReply("no need to check, friday works").answer).toBe("yes");
    expect(parseReply("don't need to check, friday works").answer).toBe("yes");
    expect(parseReply("seguramente sí").answer).toBe("yes");
    expect(parseReply("let's see if friday works").answer).toBe("unsure");
    expect(parseReply("a ver si puedo").answer).toBe("unsure");
  });

  test("hedges that already read as hedges stay hedges", () => {
    for (const text of ["no se", "idk", "maybe", "let me check", "i'll see"]) {
      const r = parseReply(text);
      expect(r.answer).toBe("unsure");
      expect(r.reason).toBe("hedge");
    }
    expect(parseReply("yes").answer).toBe("yes");
    expect(parseReply("no").answer).toBe("no");
  });
});
