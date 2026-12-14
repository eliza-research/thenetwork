import { describe, expect, test } from "vitest";
import { VideoOutreachEngine } from "../src/video-outreach.ts";
const input = (callId: string) => ({
  callId, provider: "simli" as const, counterpartyName: "Harbor Venues LLC",
  kind: "OutreachSponsor" as const, relationship: "PreExistingWarm" as const,
  accreditedVerified: false, recipientAge: 34, isB2BContact: true,
  hasExplicitOptIn: true, onSuppressionList: false,
});
describe("VideoOutreachEngine call id trimming", () => {
  test("padded duplicate is refused and padded lookup finds the call", () => {
    const engine = new VideoOutreachEngine();
    const first = engine.scheduleCall(input(" call1 "));
    expect(first.ok).toBe(true);
    if (first.ok) expect(first.call.callId).toBe("call1");
    expect(engine.getCall(" call1 ")?.callId).toBe("call1");
    expect(engine.scheduleCall(input("call1")).ok).toBe(false);
  });
});
