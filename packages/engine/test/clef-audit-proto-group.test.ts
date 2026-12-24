import { describe, expect, test } from "vitest";
import { auditRatings, formatAudit, type AuditMember } from "../src/packs/love/clef-fit/audit.ts";

const members = (group: string, n: number, base: number): AuditMember[] =>
  Array.from({ length: n }, (_, i) => ({ id: `${group}-${i}`, overall: base + i, group }));

describe("auditRatings group names", () => {
  test("a group named __proto__ is reported in scores, not swallowed by the prototype setter", () => {
    const report = auditRatings([...members("__proto__", 15, 0), ...members("other", 15, 100)]);
    expect(Object.prototype.hasOwnProperty.call(report.scores, "__proto__")).toBe(true);
    expect(report.scores["__proto__"]?.n).toBe(15);
    expect(report.scores["other"]?.n).toBe(15);
    expect(formatAudit(report)).toContain("__proto__");
  });

  test("a suppressed group named __proto__ keeps its count", () => {
    const report = auditRatings(members("__proto__", 3, 0));
    expect(Object.prototype.hasOwnProperty.call(report.suppressed, "__proto__")).toBe(true);
    expect(report.suppressed["__proto__"]).toBe(3);
    expect(formatAudit(report)).toContain("__proto__");
    expect(formatAudit(report)).toContain("suppressed (n=3 < 15)");
  });
});
