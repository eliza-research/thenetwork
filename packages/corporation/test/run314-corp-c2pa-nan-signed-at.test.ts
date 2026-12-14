import { describe, expect, test } from "vitest";
import { buildC2paProvenance, isValidC2paProvenance } from "../src/video-outreach.ts";

describe("corp-c2pa-nan-signed-at", () => {
  test("corp-c2pa-nan-signed-at", () => {
    expect(() => buildC2paProvenance({ callId: "c1", provider: "livekit", disclosureText: "You are speaking with an AI representative.", atMs: NaN })).toThrow(/finite/);
    expect(isValidC2paProvenance(buildC2paProvenance({ callId: "c1", provider: "livekit", disclosureText: "You are speaking with an AI representative.", atMs: 1_700_000_000_000 }))).toBe(true);
  });
});
