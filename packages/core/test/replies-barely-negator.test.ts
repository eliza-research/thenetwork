import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply near-miss qualifiers before a yes word", () => {
  test.each(["barely sure", "scarcely sure", "i'm barely sure", "barely definitely"])(
    "%s is unsure, not yes",
    text => {
      expect(parseReply(text).answer).toBe("unsure");
    },
  );

  test("unqualified and already-handled forms are unchanged", () => {
    expect(parseReply("sure").answer).toBe("yes");
    expect(parseReply("definitely").answer).toBe("yes");
    expect(parseReply("hardly sure").answer).toBe("unsure");
    expect(parseReply("i can barely wait").answer).toBe("yes");
  });
});
