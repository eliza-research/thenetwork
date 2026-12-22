import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply will-miss refusals", () => {
  const refused = [
    "I will miss it",
    "I will have to miss it",
    "Sorry, work ran late, I will miss it",
    "I'll miss this one",
    "I have to miss that",
    "I am going to miss it",
    "I'll miss this",
    "I'll miss that tonight",
  ];
  for (const text of refused) {
    test(`"${text}" is a no, not a yes`, () => {
      expect(parseReply(text).answer).toBe("no");
    });
  }

  const kept = [
    ["I will be there", "yes"],
    ["I would not miss it", "yes"],
    ["No way I'd miss it", "yes"],
    ["I will miss you", "yes"],
    ["I'll miss that train, so I'm taking the next one", "unsure"],
    ["I'll miss this bus, so I'm walking", "unsure"],
  ] as const;
  for (const [text, answer] of kept) {
    test(`"${text}" stays ${answer}`, () => {
      expect(parseReply(text).answer).toBe(answer);
    });
  }
});
