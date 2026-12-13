import { describe, expect, it } from "vitest";
import { buildC2paProvenance, DEFAULT_AI_DISCLOSURE_TEXT, isValidC2paProvenance } from "../src/video-outreach.ts";

describe("isValidC2paProvenance negation", () => {
  it("rejects negated badge/assertion, accepts built provenance", () => {
    const good = buildC2paProvenance({ callId: "call_1", provider: "livekit", disclosureText: DEFAULT_AI_DISCLOSURE_TEXT, atMs: 1_700_000_000_000 });
    expect(isValidC2paProvenance(good)).toBe(true);
    expect(isValidC2paProvenance({ ...good, badgeLabel: "Not AI - human" })).toBe(false);
    expect(isValidC2paProvenance({ ...good, syntheticDisclosureAssertion: "not synthetic, human generated" })).toBe(false);
  });
});
