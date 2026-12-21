import { describe, expect, it } from "vitest";
import { optOutPhrase, parseOptOut } from "../src/replies.ts";

describe("negated opt-out with ever intensifier", () => {
  it("does not opt out a member who says never stop texting me", () => {
    for (const text of [
      "don't ever stop texting me",
      "never ever stop texting me",
      "do not ever stop texting me",
      "I don't want you to ever stop texting me",
      "don't ever unsubscribe me",
      "don't you ever stop texting me",
      "don't you stop texting me",
    ]) {
      expect(parseOptOut(text).match, text).toBe("none");
      expect(optOutPhrase(text), text).toBe(false);
    }
  });
  it("keeps genuine stops and ever-refusals as opt-outs", () => {
    expect(parseOptOut("don't stop texting me").match).toBe("none");
    expect(parseOptOut("don't ever text me").match).toBe("likely");
    expect(parseOptOut("stop texting me").match).toBe("likely");
    expect(parseOptOut("don't ever stop texting me, but stop sending emails").match).toBe("likely");
  });
});
