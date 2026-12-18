import { describe, expect, it } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply reversal without commas", () => {
  it("takes the correction after a reversal word, like the comma form", () => {
    // A reversal replaces what came before it (see the parseReply header):
    // the negator before "wait"/"actually" must not negate the corrected yes.
    expect(parseReply("no, wait, yes").answer).toBe("yes");
    expect(parseReply("no wait yes").answer).toBe("yes");
    expect(parseReply("no actually yes").answer).toBe("yes");
    expect(parseReply("nah wait yes").answer).toBe("yes");
    expect(parseReply("no wait yeah").answer).toBe("yes");
    expect(parseReply("no wait i can").answer).toBe("yes");
    expect(parseReply("no scratch that yes").answer).toBe("yes");
  });

  it("keeps a yes-to-no reversal as a no", () => {
    expect(parseReply("yes wait no").answer).toBe("no");
    expect(parseReply("yeah actually no").answer).toBe("no");
  });

  it("still negates a yes after the reversal word", () => {
    expect(parseReply("wait not yes").answer).toBe("no");
    expect(parseReply("no wait not yes").answer).toBe("no");
    expect(parseReply("not sure").answer).toBe("unsure");
  });
});
