import { describe, expect, test } from "vitest";
import { VideoOutreachEngine } from "../src/video-outreach.ts";
const schedule = (engine: VideoOutreachEngine, callId: string) => engine.scheduleCall({
  callId, provider: "simli", counterpartyName: "Harbor Venues LLC",
  kind: "OutreachSponsor", relationship: "PreExistingWarm",
  accreditedVerified: false, recipientAge: 34, isB2BContact: true,
  hasExplicitOptIn: true, onSuppressionList: false,
});
describe("VideoOutreachEngine call action trimming", () => {
  test("padded ids run the call lifecycle and the opt-out halt", () => {
    const engine = new VideoOutreachEngine();
    expect(schedule(engine, "call1").ok).toBe(true);
    expect(engine.deliverDisclosure(" call1 ").ok).toBe(true);
    expect(engine.connectCall(" call1 ").ok).toBe(true);
    expect(engine.appendTranscript(" call1 ", "avatar", "Hello from the Network team.").ok).toBe(true);
    expect(engine.meterCost(" call1 ", 10).ok).toBe(true);
    expect(engine.endCall(" call1 ").ok).toBe(true);
    expect(schedule(engine, "call2").ok).toBe(true);
    expect(engine.haltOnOptOut(" call2 ").ok).toBe(true);
  });
});
