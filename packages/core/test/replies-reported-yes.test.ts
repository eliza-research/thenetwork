import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply reported yes", () => {
  test("a yes reported from someone else is not the member's consent", () => {
    for (const text of [
      "she said yes",
      "Ana said yes",
      "my friend said yes",
      "they said sure",
      'she said "yes"',
      "mom said ok",
      "my roommate said sounds good",
      "he told me yes",
    ]) {
      expect(parseReply(text).answer, text).toBe("unsure");
    }
  });

  test("the member's own yes still counts", () => {
    expect(parseReply("yes").answer).toBe("yes");
    expect(parseReply("i said yes").answer).toBe("yes");
    expect(parseReply("she said yes, and i agree").answer).toBe("yes");
    expect(parseReply("yes, she said yes too").answer).toBe("yes");
  });
});
