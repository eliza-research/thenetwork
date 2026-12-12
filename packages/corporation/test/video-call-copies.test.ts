import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { DEFAULT_AI_DISCLOSURE_TEXT, VideoOutreachEngine } from "../src/index.ts";

describe("video call copies", () => {
  it("mutating returned transcript, tool call and cost rows does not rewrite stored state", () => {
    const engine = new VideoOutreachEngine({ clock: new SimClock(Date.UTC(2026, 10, 10, 15, 30, 0)) });
    const sched = engine.scheduleCall({
      callId: "call_copy_01", provider: "simli", counterpartyName: "Harbor Venues LLC",
      counterpartyId: "cp_harbor_01", kind: "OutreachSponsor", relationship: "PreExistingWarm",
      accreditedVerified: false, recipientAge: 34, isB2BContact: true, hasExplicitOptIn: true,
      onSuppressionList: false,
    });
    expect(sched.ok).toBe(true);
    expect(engine.deliverDisclosure("call_copy_01", DEFAULT_AI_DISCLOSURE_TEXT).ok).toBe(true);
    expect(engine.connectCall("call_copy_01", 120).ok).toBe(true);
    const appended = engine.appendTranscript("call_copy_01", "avatar", "Hello there.");
    expect(appended.ok).toBe(true);
    if (appended.ok) appended.entry.text = "edited";
    const tool = engine.executeToolCall("call_copy_01", "lookup", { x: 1 });
    expect(tool.ok).toBe(true);
    if (tool.ok) tool.toolCall.args.x = 2;
    expect(engine.meterCost("call_copy_01", 50).ok).toBe(true);
    const returned = engine.getCall("call_copy_01")!;
    returned.transcript[0]!.text = "edited again";
    returned.toolCalls[0]!.args.x = 3;
    if (returned.emittedCostRows[0]) returned.emittedCostRows[0].costUsd = 0;
    const fresh = engine.getCall("call_copy_01")!;
    expect(fresh.transcript[0]!.text).toBe("Hello there.");
    expect(fresh.toolCalls[0]!.args.x).toBe(1);
    expect(fresh.emittedCostRows[0]?.costUsd).not.toBe(0);
  });
});
