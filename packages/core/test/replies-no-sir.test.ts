import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply formal address refusals", () => {
  const refused = [
    "no sir",
    "no ma'am",
    "no maam",
    "No sir.",
    "no sir, thanks",
    "no ma'am, thank you",
  ];
  for (const text of refused) {
    test(`"${text}" reads as a refusal, like "yes sir" reads as a yes`, () => {
      const r = parseReply(text);
      expect(r.answer).toBe("no");
      expect(r.reason).toBe("refusal");
    });
  }

  test("the yes twins still read as yes", () => {
    expect(parseReply("yes sir").answer).toBe("yes");
    expect(parseReply("yes ma'am").answer).toBe("yes");
  });

  test("refusals that already read as no stay no", () => {
    expect(parseReply("no, sir").answer).toBe("no");
    expect(parseReply("no thanks").answer).toBe("no");
    expect(parseReply("no").answer).toBe("no");
  });

  test("a determiner no before another word is not an answer", () => {
    expect(parseReply("no sirens").answer).toBe("unsure");
    expect(parseReply("no sirens tonight").answer).toBe("unsure");
    expect(parseReply("sir").answer).toBe("unsure");
  });
});
