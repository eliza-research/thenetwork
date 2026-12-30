import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply dice and chance refusals", () => {
  const nos = ["no dice", "no dice, sorry", "not a chance", "not a chance!"];
  for (const text of nos) {
    test(`"${text}" reads as a no`, () => {
      expect(parseReply(text).answer, text).toBe("no");
    });
  }

  test("refusing to miss it is not a refusal", () => {
    expect(parseReply("not a chance i'd miss it").answer).not.toBe("no");
    expect(parseReply("no way i'd miss it").answer).toBe("yes");
  });

  test("neighbouring refusals keep their readings", () => {
    expect(parseReply("no way").answer).toBe("no");
    expect(parseReply("hard pass").answer).toBe("no");
  });
});
