import { describe, expect, it } from "vitest";
import { reportsFromCases } from "../src/health.ts";

type Cases = Parameters<typeof reportsFromCases>[0];
type Opps = Parameters<typeof reportsFromCases>[1];

describe("reportsFromCases duplicate report events", () => {
  it("lists the same report event once, not twice under one id", () => {
    const cases = [{
      id: "case-1", memberId: "member-b", level: "watch", status: "open",
      events: [
        { kind: "report_received", at: 1000, by: "member-a" },
        { kind: "report_received", at: 1000, by: "member-a" },
      ],
    }] as unknown as Cases;
    const opps = [{ id: "past", participants: ["member-a", "member-b"], meetingAt: 500, source: "live" }] as unknown as Opps;
    const reports = reportsFromCases(cases, opps);
    expect(reports).toHaveLength(1);
    expect(reports[0]?.id).toBe("case-1:member-a:1000");
  });

  it("still lists two reports at different times", () => {
    const cases = [{
      id: "case-1", memberId: "member-b", level: "watch", status: "open",
      events: [
        { kind: "report_received", at: 1000, by: "member-a" },
        { kind: "report_received", at: 2000, by: "member-a" },
      ],
    }] as unknown as Cases;
    const opps = [{ id: "past", participants: ["member-a", "member-b"], meetingAt: 500, source: "live" }] as unknown as Opps;
    expect(reportsFromCases(cases, opps)).toHaveLength(2);
  });
});
