import { describe, expect, test } from "vitest";
import { isValidC2paProvenance } from "../src/video-outreach.ts";

describe("corp-c2pa-negated-disclosure", () => {
  test("corp-c2pa-negated-disclosure", () => {
    const meta = { specVersion: "c2pa-2.1", claimGenerator: "corp-video/1", manifestHash: `sha256:${"a".repeat(64)}`, syntheticDisclosureAssertion: "c2pa.ai_generated synthetic media", badgeLabel: "AI generated", signedAtMs: 1000, streamBinding: "live_avatar_stream" } as never;
    expect(isValidC2paProvenance(meta)).toBe(true);
    expect(isValidC2paProvenance({ ...(meta as object), syntheticDisclosureAssertion: "not synthetic media" } as never)).toBe(false);
    expect(isValidC2paProvenance({ ...(meta as object), badgeLabel: "not AI" } as never)).toBe(false); expect(isValidC2paProvenance({ ...(meta as object), badgeLabel: "Not an AI avatar" } as never)).toBe(false); expect(isValidC2paProvenance({ ...(meta as object), syntheticDisclosureAssertion: "not a synthetic recording" } as never)).toBe(false); expect(isValidC2paProvenance({ ...(meta as object), syntheticDisclosureAssertion: "isn't synthetic" } as never)).toBe(false);
  });
});
