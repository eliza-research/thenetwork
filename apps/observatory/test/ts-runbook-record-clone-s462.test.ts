import { describe, expect, test } from "vitest";
import { TsIncidentRunbook } from "../src/ts-runbook.ts";

const clock = { now: () => 1_700_000_000_000 } as never;
const quarantine = {
  app: "friendship", memberId: "m1", conflictSignals: ["dob_conflict"],
  officerName: "Jane Doe", actor: "safety-1", reason: "conflicting age signals",
} as never;

describe("TsIncidentRunbook stored records", () => {
  test("mutating a returned or snapshot record does not rewrite the stored audit record", () => {
    const runbook = new TsIncidentRunbook(clock);
    const returned = runbook.quarantineAgeConflict(quarantine);
    (returned as { officerName: string }).officerName = "Mallory";
    (returned.conflictSignals as string[]).push("forged");
    const snap = runbook.snapshot();
    (snap.ageConflicts[0] as { officerName: string }).officerName = "Mallory";
    const after = runbook.snapshot().ageConflicts[0]!;
    expect(after.officerName).toBe("Jane Doe");
    expect(after.conflictSignals).toEqual(["dob_conflict"]);
  });

  test("mutating a prepared escalation after commit does not rewrite the stored record", () => {
    const runbook = new TsIncidentRunbook(clock);
    const prepared = runbook.prepareNcmecEscalation({
      app: "friendship", memberId: "m1", severity: "grooming_solicitation",
      evidenceSummary: "off-platform solicitation", officerName: "Jane Doe",
      actor: "safety-1", reason: "mandatory filing",
    } as never);
    runbook.commitNcmecEscalation(prepared);
    (prepared as { officerName: string }).officerName = "Mallory";
    expect(runbook.snapshot().ncmecEscalations[0]!.officerName).toBe("Jane Doe");
  });
});
