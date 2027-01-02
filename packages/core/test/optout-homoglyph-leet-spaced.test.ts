import { describe, expect, it } from "vitest";
import { optOutPhrase, parseOptOut } from "../src/replies.ts";

describe("parseOptOut homoglyph, leet and spaced STOP spellings", () => {
  it("reads a homoglyph STOP like the plain spelling", () => {
    expect(parseOptOut("st\u043ep").match).toBe("exact"); // Cyrillic о
    expect(parseOptOut("unsubscr\u0456be").match).toBe("exact"); // Cyrillic і
    expect(parseOptOut("st\u043ep texting me").match).toBe("likely");
    expect(parseOptOut("d\u043en't text me").match).toBe("likely");
  });
  it("reads a leet or spaced STOP like the plain spelling", () => {
    expect(parseOptOut("st0p").match).toBe("exact");
    expect(parseOptOut("s t o p").match).toBe("exact");
  });
  it("reads the same spellings in the strict free-text reading", () => {
    expect(optOutPhrase("unsubscr\u0456be")).toBe(true);
    expect(optOutPhrase("st\u043ep texting me")).toBe(true);
    expect(optOutPhrase("d\u043en't text me")).toBe(true);
    expect(optOutPhrase("st0p texting me")).toBe(true);
    expect(optOutPhrase("s t o p texting me")).toBe(true);
  });
  it("keeps negated and benign phrasings as no opt-out", () => {
    expect(parseOptOut("don't stop texting me").match).toBe("none");
    expect(optOutPhrase("don't stop texting me")).toBe(false);
    expect(parseOptOut("can you stop by at 7").match).toBe("none");
    expect(parseOptOut("cancel the date").match).toBe("none");
  });
});
