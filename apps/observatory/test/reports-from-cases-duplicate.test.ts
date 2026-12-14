import { describe, expect, test } from "vitest";
import { reportsFromCases } from "../src/health.ts";

type Cases = Parameters<typeof reportsFromCases>[0];
type Opps = Parameters<typeof reportsFromCases>[1];

const opp = { id: "opp-1", participants: ["member-a", "member-b"], meetingAt: 500, source: "live" } as unknown as Opps[number];

describe("reportsFromCases repeated events", () => {
  test("the same report_received event twice yields one report, distinct events stay", () => {
    const cases = [
      {
        id: "case-1",
        memberId: "member-b",
        level: "watch",
        status: "open",
        events: [
          { kind: "report_received", at: 1000, by: "member-a" },
          { kind: "report_received", at: 1000, by: "member-a" },
          { kind: "report_received", at: 2000, by: "member-a" },
        ],
      },
    ] as unknown as Cases;
    const reports = reportsFromCases(cases, [opp]);
    expect(reports.map((report) => report.id)).toEqual(["case-1:member-a:1000", "case-1:member-a:2000"]);
  });

  test("a single report event still yields its report", () => {
    const cases = [
      {
        id: "case-1",
        memberId: "member-b",
        level: "watch",
        status: "open",
        events: [{ kind: "report_received", at: 1000, by: "member-a" }],
      },
    ] as unknown as Cases;
    expect(reportsFromCases(cases, [opp])).toHaveLength(1);
  });
});
