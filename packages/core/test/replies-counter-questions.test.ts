import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply counter-offer questions", () => {
  const offered = [
    "how about friday",
    "how about friday?",
    "what about saturday",
    "how about tomorrow",
    "how about 7pm",
    "how about next week",
    "what about next weekend",
    "que tal el viernes",
    "que tal el sabado",
    "yes, how about friday",
  ];
  for (const text of offered) {
    test(`"${text}" offers another time, like "another day"`, () => {
      const r = parseReply(text);
      expect(r.answer).toBe("unsure");
      expect(r.counter).toBe(true);
    });
  }

  test("about without a time is not a counter-offer", () => {
    expect(parseReply("how about it").counter).toBe(false);
    expect(parseReply("what about you").counter).toBe(false);
  });

  test("existing counter and refusal readings stay put", () => {
    expect(parseReply("another day").counter).toBe(true);
    expect(parseReply("rain check").counter).toBe(true);
    expect(parseReply("friday works").answer).toBe("yes");
    expect(parseReply("no, but friday works").answer).toBe("no");
    const r = parseReply("not thursday, but friday works");
    expect(r.answer).toBe("unsure");
    expect(r.counter).toBe(true);
  });
});
