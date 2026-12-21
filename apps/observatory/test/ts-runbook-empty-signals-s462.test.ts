import { describe, expect, test } from "vitest";
import { TsIncidentRunbook } from "../src/ts-runbook.ts";

const clock = { now: () => 1_700_000_000_000 } as never;
const base = {
  app: "friendship", memberId: "m1",
  officerName: "Jane Doe", actor: "safety-1", reason: "conflicting age signals",
};

describe("TsIncidentRunbook age-conflict quarantine", () => {
  test("a quarantine with no conflict signal is refused, not held with an empty list", () => {
    const runbook = new TsIncidentRunbook(clock);
    expect(() => runbook.quarantineAgeConflict({ ...base, conflictSignals: [] } as never)).toThrow("conflictSignals");
    expect(() => runbook.quarantineAgeConflict({ ...base, conflictSignals: [" ", ""] } as never)).toThrow("conflictSignals");
    expect(runbook.snapshot().ageConflicts).toEqual([]);
  });

  test("a quarantine with a real signal still records it, trimmed", () => {
    const runbook = new TsIncidentRunbook(clock);
    const record = runbook.quarantineAgeConflict({ ...base, conflictSignals: [" dob_conflict "] } as never);
    expect(record.conflictSignals).toEqual(["dob_conflict"]);
    expect(record.actor).toBe("safety-1");
  });
});
