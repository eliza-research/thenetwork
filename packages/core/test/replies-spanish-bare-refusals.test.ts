import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply Spanish bare refusals", () => {
  for (const text of ["nunca", "jamás", "nunca jamás", "nunca en la vida", "ni de broma", "ni en broma", "ni pensarlo", "en absoluto", "que va", "de ninguna forma", "lo siento, nunca", "nunca, gracias"]) {
    test(`"${text}" reads as a no, like "para nada"`, () => {
      expect(parseReply(text).answer).toBe("no");
    });
  }
  test("descriptive, hedged and questioned forms are unchanged", () => {
    expect(parseReply("nunca he ido").answer).toBe("unsure");
    expect(parseReply("nunca digas nunca").answer).toBe("unsure");
    expect(parseReply("tal vez nunca").answer).toBe("unsure");
    expect(parseReply("tal vez, nunca").answer).toBe("unsure");
    expect(parseReply("nunca?").answer).toBe("unsure");
    expect(parseReply("el nunca va").answer).toBe("unsure");
    expect(parseReply("que va a pasar").answer).toBe("unsure");
    expect(parseReply("nunca el jueves").answer).toBe("no");
    expect(parseReply("para nada").answer).toBe("no");
    expect(parseReply("de ninguna manera").answer).toBe("no");
    expect(parseReply("si").answer).toBe("yes");
    // "en absoluto" intensifies a preceding yes; only the bare clause refuses.
    expect(parseReply("si, en absoluto").answer).toBe("yes");
    expect(parseReply("claro, en absoluto").answer).toBe("yes");
    expect(parseReply("en absoluto").answer).toBe("no");
  });
});
