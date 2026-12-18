import { describe, expect, it } from "vitest";
import { reportsFromCases } from "../src/health.ts";

type Cases = Parameters<typeof reportsFromCases>[0];
type Opps = Parameters<typeof reportsFromCases>[1];

const casesAt = (at: number): Cases =>
  [
    {
      id: "case-1",
      memberId: "member-b",
      level: "watch",
      status: "open",
      events: [{ kind: "report_received", at, by: "member-a" }],
    },
  ] as unknown as Cases;

const opp = (id: string, meetingAt: number, source = "live", state = "COMPLETED"): Opps[number] =>
  ({ id, participants: ["member-a", "member-b"], meetingAt, source, state }) as unknown as Opps[number];

describe("reportsFromCases", () => {
  it("does not count a meeting that had not happened yet when the report arrived", () => {
    expect(reportsFromCases(casesAt(1000), [opp("future", 2000)])).toEqual([]);
  });

  it("attaches the report to the latest meeting before it, not a future one", () => {
    const reports = reportsFromCases(casesAt(1000), [opp("past", 500), opp("future", 2000)]);
    expect(reports).toHaveLength(1);
    expect(reports[0]?.opportunityId).toBe("past");
  });

  it("still counts a meeting that already happened before the report", () => {
    const reports = reportsFromCases(casesAt(1000), [opp("past", 500)]);
    expect(reports).toHaveLength(1);
    expect(reports[0]?.opportunityId).toBe("past");
  });

  it("does not count a meeting that was cancelled before it could happen", () => {
    expect(reportsFromCases(casesAt(1000), [opp("cancelled", 500, "live", "CANCELLED")])).toEqual([]);
    expect(reportsFromCases(casesAt(1000), [opp("declined", 500, "live", "DECLINED")])).toEqual([]);
  });

  it("attaches the report to an earlier meeting that happened, not a later cancelled one", () => {
    const reports = reportsFromCases(casesAt(1000), [opp("held", 400), opp("cancelled", 900, "live", "CANCELLED")]);
    expect(reports).toHaveLength(1);
    expect(reports[0]?.opportunityId).toBe("held");
  });

  it("ignores shadow opportunities", () => {
    expect(reportsFromCases(casesAt(1000), [opp("shadow-past", 500, "shadow")])).toEqual([]);
  });
});
