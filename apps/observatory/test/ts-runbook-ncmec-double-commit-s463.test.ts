import { describe, expect, test } from "vitest";
import { TsIncidentRunbook } from "../src/ts-runbook.ts";

const clock = { now: () => 1_700_000_000_000 } as never;
const input = {
  app: "friendship", memberId: "m1", severity: "grooming_solicitation",
  evidenceSummary: "off-platform solicitation", officerName: "Jane Doe",
  actor: "safety-1", reason: "mandatory filing",
} as never;

describe("TsIncidentRunbook NCMEC commit", () => {
  test("committing the same prepared escalation twice stores it once", () => {
    const runbook = new TsIncidentRunbook(clock);
    const prepared = runbook.prepareNcmecEscalation(input);
    runbook.commitNcmecEscalation(prepared);
    expect(() => runbook.commitNcmecEscalation(prepared)).toThrow("already committed");
    expect(runbook.snapshot().ncmecEscalations).toHaveLength(1);
  });

  test("a second, distinct escalation still commits", () => {
    const runbook = new TsIncidentRunbook(clock);
    runbook.escalateNcmecCyberTipline(input);
    runbook.escalateNcmecCyberTipline(input);
    const ids = runbook.snapshot().ncmecEscalations.map((r) => r.incidentId);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });
});
