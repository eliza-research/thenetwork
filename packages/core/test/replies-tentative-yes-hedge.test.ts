import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply tentative yes hedges", () => {
  const hedged = [
    "tentatively yes",
    "yes, tentatively",
    "provisionally yes",
    "yes pending confirmation",
    "soft yes",
  ];
  for (const text of hedged) {
    test(`"${text}" is unsure leaning yes, not a firm yes`, () => {
      const r = parseReply(text);
      expect(r.answer).toBe("unsure");
      expect(r.leaning).toBe("yes");
    });
  }

  test("controls stay firm / hedged as before", () => {
    expect(parseReply("yes").answer).toBe("yes");
    const probably = parseReply("probably yes");
    expect(probably.answer).toBe("unsure");
    expect(probably.leaning).toBe("yes");
  });
});
