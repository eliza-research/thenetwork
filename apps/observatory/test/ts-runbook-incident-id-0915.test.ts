import { describe, expect, test } from "vitest";
import { TsIncidentRunbook } from "../src/ts-runbook.ts";

const input = {
  app: "love",
  memberId: "member_1",
  severity: "grooming_solicitation",
  evidenceSummary: "summary",
  officerName: "Officer Name",
  actor: "staff_1",
  reason: "mandatory report",
} as never;

describe("TsIncidentRunbook incident ids", () => {
  test("two preparations at one clock reading get distinct ids", () => {
    const runbook = new TsIncidentRunbook({ now: () => 1_700_000_000_000 });
    const first = runbook.prepareNcmecEscalation(input);
    const second = runbook.prepareNcmecEscalation(input);
    expect(second.incidentId).not.toBe(first.incidentId);
    runbook.commitNcmecEscalation(first);
    runbook.commitNcmecEscalation(second);
    expect(runbook.snapshot().ncmecEscalations).toHaveLength(2);
  });

  test("committing the same prepared record twice stores it once", () => {
    const runbook = new TsIncidentRunbook({ now: () => 1_700_000_000_000 });
    const record = runbook.prepareNcmecEscalation(input);
    runbook.commitNcmecEscalation(record);
    runbook.commitNcmecEscalation(record);
    expect(runbook.snapshot().ncmecEscalations).toHaveLength(1);
  });
});
