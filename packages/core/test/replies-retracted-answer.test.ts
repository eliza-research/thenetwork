import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply trailing retraction", () => {
  const retracted = [
    "yes jk",
    "yeah jk",
    "yes nvm",
    "yes, never mind",
    "sounds fun jk",
    "i'm in, scratch that",
    "yes. changed my mind",
    "yes just kidding",
    "no jk",
    "no nvm",
    "👍 jk",
  ];
  for (const text of retracted) {
    test(`"${text}" takes the answer back and asks again`, () => {
      const r = parseReply(text);
      expect(r.answer).toBe("unsure");
      expect(r.reason).toBe("retracted");
    });
  }

  const kept: [string, string][] = [
    ["yes", "yes"],
    ["yes actually", "yes"],
    ["actually yes", "yes"],
    ["jk yes", "yes"],
    ["yes wait", "yes"],
    ["yes. actually no", "no"],
    ["yes jk no", "no"],
    ["nvm, can't", "no"],
    ["no", "no"],
    ["ok no", "no"],
    ["👍", "yes"],
    ["👎", "no"],
  ];
  for (const [text, answer] of kept) {
    test(`"${text}" still reads ${answer}`, () => {
      expect(parseReply(text).answer).toBe(answer);
    });
  }
});
