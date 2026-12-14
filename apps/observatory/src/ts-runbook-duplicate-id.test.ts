import { describe, expect, it } from "vitest";
import { TsIncidentRunbook } from "./ts-runbook.ts";
const input = { app: "ntwrk" as never, memberId: "m1", severity: "grooming_solicitation" as const, evidenceSummary: "summary", officerName: "Officer A", actor: "staff", reason: "escalation reason" };
describe("TsIncidentRunbook prepared ids", () => {
  it("gives two prepared escalations different incident ids", () => {
    const book = new TsIncidentRunbook({ now: () => 1_700_000_000_000 } as never);
    const a = book.prepareNcmecEscalation(input);
    const b = book.prepareNcmecEscalation(input);
    expect(a.incidentId).not.toBe(b.incidentId);
    book.commitNcmecEscalation(a);
    book.commitNcmecEscalation(b);
    const ids = book.snapshot().ncmecEscalations.map(r => r.incidentId);
    expect(new Set(ids).size).toBe(2);
  });
});
