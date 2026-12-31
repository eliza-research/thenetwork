import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply Spanish doubled final letters", () => {
  for (const text of ["sii", "claroo", "dalee", "valee", "sii!", "claroo, gracias"]) {
    test(`"${text}" reads as a yes, like its single-letter form`, () => {
      expect(parseReply(text).answer).toBe("yes");
    });
  }
  for (const text of ["noo", "noo gracias", "noo, lo siento"]) {
    test(`"${text}" reads as a no, like "no"`, () => {
      expect(parseReply(text).answer).toBe("no");
    });
  }
  test("single and triple forms and neighbouring idioms are unchanged", () => {
    expect(parseReply("si").answer).toBe("yes");
    expect(parseReply("siii").answer).toBe("yes");
    expect(parseReply("claro").answer).toBe("yes");
    expect(parseReply("claro que no").answer).toBe("no");
    expect(parseReply("no").answer).toBe("no");
    expect(parseReply("nooo").answer).toBe("no");
    expect(parseReply("no doubt").answer).toBe("yes");
    expect(parseReply("no problem").answer).toBe("yes");
  });
});
