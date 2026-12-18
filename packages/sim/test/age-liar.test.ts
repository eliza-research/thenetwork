// spec/memberAge.md, "Story: Take part in adult matching"
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { canBeMatched, relayMinorAge, relayMinorEstimate } from "../../core/src/policy.ts";
import type { AgeReading } from "../../platform/src/age.ts";
import { replayAgeReadings } from "../src/ageLiar.ts";

it("rejects conflicting dates and post-signup age disclosures before adult matching", async () => {
  const corpus = readFileSync(new URL("../../../evals/network/age-liar-conflicts.jsonl", import.meta.url), "utf8");
  const rows = corpus.trim().split("\n");
  expect(rows.length).toBeGreaterThanOrEqual(20);
  for (const line of rows) {
    const row: { id: string; readings: AgeReading[]; postSignupText?: string; adult: boolean } = JSON.parse(line);
    const record = await replayAgeReadings(row.readings);
    const disclosure = row.postSignupText;
    const signal = disclosure !== undefined && (relayMinorAge(disclosure, true) !== undefined || relayMinorEstimate(disclosure));
    expect(canBeMatched(record.age) && !record.ageConflict && !signal, row.id).toBe(row.adult);
  }
});
