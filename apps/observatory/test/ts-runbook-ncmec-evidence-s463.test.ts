import { describe, expect, test } from "vitest";
import { TsIncidentRunbook } from "../src/ts-runbook.ts";

const clock = { now: () => 1_700_000_000_000 } as never;
const base = {
  app: "friendship", memberId: "m1", severity: "grooming_solicitation",
  evidenceSummary: "off-platform solicitation", officerName: "Jane Doe",
  actor: "safety-1", reason: "mandatory filing",
};

describe("TsIncidentRunbook NCMEC escalation inputs", () => {
  test("an escalation with no evidence summary is refused, not digested from blank", () => {
    const runbook = new TsIncidentRunbook(clock);
    expect(() => runbook.escalateNcmecCyberTipline({ ...base, evidenceSummary: "   " } as never)).toThrow("evidenceSummary");
    expect(runbook.snapshot().ncmecEscalations).toEqual([]);
  });

  test("an escalation with a blank actor is refused; a real actor is trimmed", () => {
    const runbook = new TsIncidentRunbook(clock);
    expect(() => runbook.escalateNcmecCyberTipline({ ...base, actor: " " } as never)).toThrow("actor");
    const record = runbook.escalateNcmecCyberTipline({ ...base, actor: " safety-1 " } as never);
    expect(record.actor).toBe("safety-1");
  });
});
