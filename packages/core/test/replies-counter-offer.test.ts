import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply counter-offer after a refused time", () => {
  const offered = [
    "Not Thursday, but Friday works",
    "not Thursday but Friday works",
    "can't do Thursday but Friday works",
    "I'm not around Thursday but Friday works",
    "I'm not free Thursday but Friday works",
    "can't tonight but tomorrow works",

    "not this week but next week works",
  ];
  for (const text of offered) {
    test(`"${text}" offers the other time`, () => {
      const r = parseReply(text);
      expect(r.answer).toBe("unsure");
      expect(r.reason).toBe("time_refused_other_offered");
      expect(r.counter).toBe(true);
      expect(r.leaning).toBe("yes");
    });
  }

  const refused = [
    "not Thursday",
    "not Thursday but Ana said Friday works",
    "not Thursday but Friday works for Ana",
    "not Thursday but Friday works for my friend",
    'not Thursday but "Friday works"',
    "not Thursday Friday works",
    "not Thursday but Friday works poorly",
    "not Thursday but Friday works against me",
    "not Thursday but Friday doesn't work",
    "not Thursday but Friday is bad",
    "not Thursday but Friday won't work",
    "no, but Friday works",
    "please stop but tomorrow works",
  ];
  for (const text of refused) {
    test(`"${text}" stays a refusal`, () => {
      expect(parseReply(text).answer).toBe("no");
    });
  }
});
