import { describe, expect, test } from "vitest";
import { TsIncidentRunbook } from "../src/ts-runbook.ts";

const clock = { now: () => 1_700_000_000_000 } as never;
const base = {
  app: "friendship", memberId: "m1",
  officerName: "Jane Doe", actor: "safety-1", reason: "conflicting age signals",
};

describe("TsIncidentRunbook age-conflict quarantine signals", () => {
  test("the same conflict signal listed twice is stored once", () => {
    const runbook = new TsIncidentRunbook(clock);
    const record = runbook.quarantineAgeConflict({
      ...base, conflictSignals: ["dob_conflict", " dob_conflict ", "photo_age", "photo_age"],
    } as never);
    expect(record.conflictSignals).toEqual(["dob_conflict", "photo_age"]);
  });

  test("distinct signals are all kept, in order", () => {
    const runbook = new TsIncidentRunbook(clock);
    const record = runbook.quarantineAgeConflict({
      ...base, conflictSignals: ["photo_age", "dob_conflict"],
    } as never);
    expect(record.conflictSignals).toEqual(["photo_age", "dob_conflict"]);
  });
});
