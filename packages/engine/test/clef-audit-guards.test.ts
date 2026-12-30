import { describe, expect, it } from "vitest";
import { auditRatings, type AuditMember } from "../src/packs/love/clef-fit/audit.ts";

describe("auditRatings privacy suppression and input guards", () => {
  it("deduplicates member IDs so duplicate records cannot bypass minN suppression", () => {
    const dupes: AuditMember[] = Array.from({ length: 20 }, () => ({
      id: "same-person",
      overall: 0.72,
      group: "small_group",
    }));
    const report = auditRatings(dupes, { minN: 5 });
    expect(report.members).toBe(1);
    expect(report.reportedGroup).toBe(1);
    expect(report.scores["small_group"]).toBeUndefined();
    expect(report.suppressed["small_group"]).toBe(1);
  });

  it("ignores whitespace-only groups, trims padded group names, and guards invalid minN/threshold", () => {
    const members: AuditMember[] = [
      { id: "m1", overall: 0.5, group: "   " },
      { id: "m2", overall: 0.6, group: " groupA " },
      { id: "m3", overall: 0.7, group: "groupA" },
    ];
    const report = auditRatings(members, { minN: Number.NaN, threshold: Number.NaN });
    expect(report.minN).toBe(15);
    expect(report.threshold).toBe(0.8);
    expect(report.reportedGroup).toBe(2);
    expect(report.suppressed["   "]).toBeUndefined();
    expect(report.suppressed["groupA"]).toBe(2);
    expect(report.scores["groupA"]).toBeUndefined();
  });

  it("ignores non-finite memberMonths and clamps negative/non-finite outcome counters", () => {
    const members: AuditMember[] = [
      { id: "m1", overall: 0.4, group: "g1", memberMonths: Number.POSITIVE_INFINITY, proposals: 5, dates: 2, secondDates: 1 },
      { id: "m2", overall: 0.6, group: "g1", memberMonths: 2, proposals: -4, dates: Number.NaN, secondDates: 1 },
      { id: "m3", overall: 0.8, group: "g1", memberMonths: 2, proposals: 4, dates: 2, secondDates: 1 },
    ];
    const report = auditRatings(members, { minN: 2 });
    expect(report.outcomes?.byGroup).toBeDefined();
    expect(report.outcomes?.byGroup?.groups["g1"]?.n).toBe(2);
    expect(Number.isFinite(report.outcomes?.byGroup?.groups["g1"]?.rate.proposals ?? Number.NaN)).toBe(true);
    expect(Number.isFinite(report.outcomes?.byGroup?.groups["g1"]?.rate.dates ?? Number.NaN)).toBe(true);
  });
});
