import { describe, expect, test } from "vitest";
import { isValidNcmecSeverity, TsIncidentRunbook, type NcmecIncidentSeverity } from "../src/ts-runbook.ts";

const input = (severity: string) => ({
  app: "friends" as never,
  memberId: "m1",
  severity: severity as NcmecIncidentSeverity,
  evidenceSummary: "summary",
  officerName: "Officer One",
  actor: "staff",
  reason: "escalation reason",
});

describe("NCMEC severity spellings", () => {
  test("case, space and hyphen spellings name the same severity and record it canonically", () => {
    const runbook = new TsIncidentRunbook({ now: () => 1700000000000 });
    expect(isValidNcmecSeverity("CSAM-SUSPECTED")).toBe(true);
    expect(isValidNcmecSeverity(" grooming solicitation ")).toBe(true);
    expect(runbook.prepareNcmecEscalation(input("Minor Exploitation")).severity).toBe("minor_exploitation");
    expect(runbook.prepareNcmecEscalation(input("csam_suspected")).severity).toBe("csam_suspected");
  });

  test("unknown and non-string severities are still refused", () => {
    const runbook = new TsIncidentRunbook({ now: () => 1700000000000 });
    expect(isValidNcmecSeverity("other")).toBe(false);
    expect(isValidNcmecSeverity(3)).toBe(false);
    expect(() => runbook.prepareNcmecEscalation(input("csam"))).toThrow();
  });
});
