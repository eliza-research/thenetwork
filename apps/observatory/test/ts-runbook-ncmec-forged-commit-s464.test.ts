import { describe, expect, test } from "vitest";
import { TsIncidentRunbook } from "../src/ts-runbook.ts";

const clock = { now: () => 1_700_000_000_000 } as never;
const input = {
  app: "friendship", memberId: "m1", severity: "grooming_solicitation",
  evidenceSummary: "off-platform solicitation", officerName: "Jane Doe",
  actor: "safety-1", reason: "mandatory filing",
} as never;

describe("TsIncidentRunbook NCMEC commit validation", () => {
  test("a forged record that never went through prepare is refused", () => {
    const runbook = new TsIncidentRunbook(clock);
    const forged = {
      incidentId: "ncmec_forged", status: "escalated_to_ncmec",
      statute: "18 U.S.C. § 2258A", preservationHoldDays: 0,
      accountSuspended: false, teenReadyForcedFalse: false,
      severity: "grooming_solicitation", memberId: "m1",
      officerName: "Jane Doe", actor: "safety-1", reason: "mandatory filing",
      evidenceDigestSha256: "not-a-digest", teenStopTriggered: false,
    };
    expect(() => runbook.commitNcmecEscalation(forged as never)).toThrow("Invalid NCMEC");
    expect(runbook.snapshot().ncmecEscalations).toEqual([]);
  });

  test("a genuinely prepared escalation still commits", () => {
    const runbook = new TsIncidentRunbook(clock);
    const prepared = runbook.prepareNcmecEscalation(input);
    runbook.commitNcmecEscalation(prepared);
    expect(runbook.snapshot().ncmecEscalations).toHaveLength(1);
  });
});
