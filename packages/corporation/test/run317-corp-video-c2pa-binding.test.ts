import { describe, expect, test } from "vitest";
import { buildC2paProvenance, isValidC2paProvenance } from "../src/video-outreach.ts";

describe("corp-video-c2pa-binding", () => {
  test("corp-video-c2pa-binding", () => {
    const m = buildC2paProvenance({ callId: "c1", provider: "livekit" as never, disclosureText: "You are speaking with an AI representative.", atMs: 1000, streamBinding: "live_avatar_stream" });
    expect(isValidC2paProvenance({ ...m, streamBinding: "consented_recording" })).toBe(false);
    expect(isValidC2paProvenance(m)).toBe(true);
  });
});
