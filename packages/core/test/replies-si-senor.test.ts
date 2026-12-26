import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply Spanish formal address", () => {
  const yeses = ["sí señor", "si senora", "sí señorita", "si señores"];
  for (const text of yeses) {
    test(`"${text}" reads as a yes, like "yes sir"`, () => {
      expect(parseReply(text).answer).toBe("yes");
    });
  }

  const refused = [
    "no señor",
    "no señora",
    "no senorita",
    "No señor.",
    "no señor, gracias",
  ];
  for (const text of refused) {
    test(`"${text}" reads as a refusal`, () => {
      const r = parseReply(text);
      expect(r.answer).toBe("no");
      expect(r.reason).toBe("refusal");
    });
  }

  test("si + verb stays a condition, not a yes", () => {
    expect(parseReply("si puedes").answer).toBe("unsure");
    expect(parseReply("si quieres").answer).toBe("unsure");
  });

  test("the address word alone, or glued to another word, is not an answer", () => {
    expect(parseReply("señor").answer).toBe("unsure");
    expect(parseReply("no senorx").answer).toBe("unsure");
  });
});
