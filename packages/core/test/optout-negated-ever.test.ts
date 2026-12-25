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
      "don't ever ever stop texting me",
      "don't really stop texting me",
      "never really stop texting me",
      "don't ever really stop texting me",
      "don't really ever stop texting me",
      "don't you really stop texting me",
      "don't you ever ever stop texting me",
      "I don't want you to really stop texting me",
      "I don't want you to ever ever stop texting me",
      "don't really unsubscribe me",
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
    expect(parseOptOut("don't really stop texting me, but stop sending emails").match).toBe("likely");
    expect(parseOptOut("don't really text me").match).toBe("likely");
    expect(parseOptOut("never really text me").match).toBe("likely");
    expect(parseOptOut("don't ever ever text me").match).toBe("likely");
    expect(parseOptOut("don't really send me texts").match).toBe("likely");
    expect(parseOptOut("you don't really send me texts").match).toBe("none");
    expect(parseOptOut("you never really send me texts").match).toBe("none");
    expect(optOutPhrase("don't really text me")).toBe(true);
    expect(optOutPhrase("never really text me")).toBe(true);
    expect(optOutPhrase("don't really call me")).toBe(true);
    expect(parseOptOut("I don't really want to hear from you again").match).toBe("likely");
    expect(parseOptOut("I never really want to hear from you again").match).toBe("likely");
    expect(optOutPhrase("I don't really want to hear from you again")).toBe(true);
  });
});
