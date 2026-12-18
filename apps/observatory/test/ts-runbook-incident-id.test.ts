import { describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { TsIncidentRunbook } from "../src/ts-runbook.ts";

const input = {
  app: "friendship",
  memberId: "mem_1",
  severity: "grooming_solicitation",
  evidenceSummary: "summary",
  officerName: "Alex Rivera",
  actor: "safety-1",
  reason: "Mandatory filing",
} as const;

describe("TsIncidentRunbook incident ids", () => {
  test("two escalations prepared before either commits get distinct incident ids", () => {
    const runbook = new TsIncidentRunbook(new SimClock(Date.UTC(2026, 10, 1)));
    const first = runbook.prepareNcmecEscalation(input);
    const second = runbook.prepareNcmecEscalation(input);
    expect(second.incidentId).not.toBe(first.incidentId);
    runbook.commitNcmecEscalation(first);
    runbook.commitNcmecEscalation(second);
    const ids = runbook.snapshot().ncmecEscalations.map((r) => r.incidentId);
    expect(new Set(ids).size).toBe(2);
  });
});
