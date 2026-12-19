import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply miss idioms", () => {
  const yeses = [
    "i won't miss it",
    "won't miss it",
    "i will not miss it",
    "i wouldn't miss that",
    "i wouldn't miss this",
    "i don't want to miss it",
    "i do not want to miss it",
    "i don't wanna miss it",
    "not gonna miss it",
    "i'm not gonna miss it",
    "i can't miss it",
    "i cannot miss it",
    "i never miss it",
    "no way, i'd miss it",
    "no way, i'm missing it",
    "won't miss that",
    "don't want to miss that",
  ];
  for (const text of yeses) {
    test(`"${text}" reads as a yes, like "wouldn't miss it"`, () => {
      expect(parseReply(text).answer).toBe("yes");
    });
  }

  test("miss idioms that already read as yes stay yes", () => {
    expect(parseReply("i wouldn't miss it").answer).toBe("yes");
    expect(parseReply("no way i'd miss it").answer).toBe("yes");
    expect(parseReply("can't wait").answer).toBe("yes");
    expect(parseReply("never say no").answer).toBe("yes");
  });

  test("missing work or anything else stays a refusal", () => {
    expect(parseReply("i won't miss work").answer).toBe("no");
    expect(parseReply("i don't want to miss work").answer).toBe("no");
    expect(parseReply("i can't miss work").answer).toBe("no");
    expect(parseReply("no way i miss work").answer).toBe("no");
    expect(parseReply("no way, i can't come").answer).toBe("no");
    expect(parseReply("no way").answer).toBe("no");
  });
});
