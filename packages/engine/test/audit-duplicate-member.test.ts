import { describe, expect, test } from "vitest";
import { auditRatings, type AuditMember } from "../src/packs/dating/clef-fit/audit.ts";

const members: AuditMember[] = Array.from({ length: 20 }, (_, i) => ({
  id: `m${i}`, overall: i, group: i < 10 ? "a" : "b",
}));

describe("auditRatings counts each member once", () => {
  test("a repeated member row does not move the audit", () => {
    const once = auditRatings(members, { minN: 5 });
    const twice = auditRatings([...members, { id: "m0", overall: 100, group: "a" }], { minN: 5 });
    expect(twice.members).toBe(once.members);
    expect(twice.reportedGroup).toBe(once.reportedGroup);
    expect(twice.overall).toEqual(once.overall);
    expect(twice.scores).toEqual(once.scores);
  });

  test("distinct members still count separately", () => {
    const report = auditRatings(members, { minN: 5 });
    expect(report.members).toBe(20);
    expect(report.scores.a?.n).toBe(10);
    expect(report.scores.b?.n).toBe(10);
  });
});
