import { describe, expect, test } from "vitest";
import { buildC2paProvenance, isValidC2paProvenance } from "../src/video-outreach.ts";

describe("corp-video-c2pa-blank-badge", () => {
  test("corp-video-c2pa-blank-badge", () => {
    const meta = buildC2paProvenance({ callId: "c1", provider: "livekit", disclosureText: "You are speaking with an AI representative.", atMs: 1760000000000, badgeLabel: "  " }); expect(meta.badgeLabel).toContain("AI"); expect(isValidC2paProvenance(meta)).toBe(true);
    const named = buildC2paProvenance({ callId: "c1", provider: "livekit", disclosureText: "You are speaking with an AI representative.", atMs: 1760000000000, badgeLabel: " AI Agent " }); expect(named.badgeLabel).toBe("AI Agent");
  });
});
