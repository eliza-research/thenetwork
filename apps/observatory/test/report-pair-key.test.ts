import { describe, expect, test } from "vitest";
import { reportsFromCases, type SafetyInput } from "../src/health.ts";

describe("reportsFromCases pair key", () => {
  test("a separator inside one member id does not forge a date for another pair", () => {
    const opps = [{ id: "opp-1", source: "engine", participants: ["a|b", "c"], meetingAt: 100 }];
    const cases = [
      { id: "case-1", memberId: "b|c", level: "watch", status: "open",
        events: [{ kind: "report_received", by: "a", at: 200 }] },
      { id: "case-2", memberId: "c", level: "watch", status: "open",
        events: [{ kind: "report_received", by: "a|b", at: 200 }] },
    ];
    const out = reportsFromCases(cases as unknown as SafetyInput["cases"], opps as never);
    // Only the pair that actually had the meeting is a post-date report.
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ reporterId: "a|b", subjectId: "c", opportunityId: "opp-1" });
  });
});
