import { describe, expect, test } from "vitest";
import { VideoOutreachEngine } from "../src/video-outreach.ts";
const input = (over: Record<string, unknown> = {}) => ({
  provider: "simli" as const, counterpartyName: " Harbor Venues LLC ",
  counterpartyId: " cp1 ", counterpartyContact: "  ",
  kind: "OutreachSponsor" as const, relationship: "PreExistingWarm" as const,
  accreditedVerified: false, recipientAge: 34, isB2BContact: true,
  hasExplicitOptIn: true, onSuppressionList: false, ...over,
});
describe("VideoOutreachEngine counterparty trimming", () => {
  test("padded fields store trimmed and blank contact is omitted", () => {
    const engine = new VideoOutreachEngine();
    const scheduled = engine.scheduleCall(input());
    expect(scheduled.ok).toBe(true);
    if (scheduled.ok) {
      expect(scheduled.call.counterpartyName).toBe("Harbor Venues LLC");
      expect(scheduled.call.counterpartyId).toBe("cp1");
      expect(scheduled.call.counterpartyContact).toBeUndefined();
    }
    expect(engine.scheduleCall(input({ counterpartyName: "   " })).ok).toBe(false);
  });
});
