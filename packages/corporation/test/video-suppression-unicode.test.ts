import { describe, expect, test } from "vitest";
import { VideoOutreachEngine } from "../src/video-outreach.ts";

describe("video outreach suppression list unicode names", () => {
  test("a non-ASCII name is stored and matched", () => {
    const engine = new VideoOutreachEngine();
    engine.addToSuppressionList("王小明");
    expect(engine.isSuppressed("王小明")).toBe(true);
    expect(engine.isSuppressed("李小明")).toBe(false);
  });
  test("accented and unaccented names do not collide", () => {
    const engine = new VideoOutreachEngine();
    engine.addToSuppressionList("José");
    expect(engine.isSuppressed("josé")).toBe(true);
    expect(engine.isSuppressed("Jos")).toBe(false);
    expect(engine.isSuppressed("Jose")).toBe(false);
  });
  test("an opt-out blocks a rescheduled call across canonical Unicode spellings", () => {
    const engine = new VideoOutreachEngine();
    const schedule = (counterpartyName: string) => engine.scheduleCall({
      counterpartyName,
      kind: "OutreachSponsor",
      relationship: "PreExistingWarm",
      accreditedVerified: false,
      recipientAge: 34,
      isB2BContact: true,
      hasExplicitOptIn: true,
      onSuppressionList: false,
    });
    const first = schedule("  JOSE\u0301  ");
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(engine.haltOnOptOut(first.call.callId).ok).toBe(true);
    expect(schedule("José")).toMatchObject({ ok: false, code: "SUPPRESSION_LIST_BLOCKED" });
    expect(schedule("Jose").ok).toBe(true);
  });
  test("distinct vowel marks remain part of a name", () => {
    const engine = new VideoOutreachEngine();
    engine.addToSuppressionList("माला");
    expect(engine.isSuppressed("माला")).toBe(true);
    expect(engine.isSuppressed("मिला")).toBe(false);
  });
});
