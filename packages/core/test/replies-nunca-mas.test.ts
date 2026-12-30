import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply nunca mas", () => {
  for (const text of ["nunca mas", "nunca más", "nunca mas!", "nunca mas, gracias", "lo siento, nunca mas", "gracias, nunca mas"]) {
    test(`"${text}" reads as a no, like "never again"`, () => {
      expect(parseReply(text).answer).toBe("no");
    });
  }

  test("opt-out, descriptive and questioned forms are unchanged", () => {
    expect(parseReply("nunca mas mensajes").answer).toBe("unsure");
    expect(parseReply("nunca mas?").answer).toBe("unsure");
    expect(parseReply("el nunca mas va").answer).toBe("unsure");
    expect(parseReply("nunca mas lo hare").answer).toBe("unsure");
    expect(parseReply("nunca mas el jueves").answer).toBe("unsure");
    expect(parseReply("tal vez, nunca mas").answer).toBe("unsure");
    expect(parseReply("nunca he ido").answer).toBe("unsure");
    expect(parseReply("never again").answer).toBe("no");
    expect(parseReply("never again, thanks").answer).toBe("no");
    expect(parseReply("para nada").answer).toBe("no");
    expect(parseReply("si").answer).toBe("yes");
  });
});
