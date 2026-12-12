import { describe, expect, it } from "vitest";
import { attendanceAbsences, groupFeedbackAbsence, reportKindOf } from "../src/reports.ts";

describe("flaked/bailed on me reports", () => {
  it("reads them as a counterpart no-show like stood me up", () => {
    expect(reportKindOf("she flaked on me")).toBe("no_show");
    expect(reportKindOf("he bailed on me")).toBe("no_show");
    expect(reportKindOf("she stood me up")).toBe("no_show");
    expect(attendanceAbsences("she flaked on me")).toEqual({ self: false, other: true });
    expect(groupFeedbackAbsence("Ana flaked on me", [{ id: "a" as never, names: ["Ana"] }])).toEqual(["a"]);
  });

  it("keeps self and non-meeting flake wording unread", () => {
    expect(reportKindOf("I flaked on him")).not.toBe("no_show");
    expect(reportKindOf("he flaked on his exam")).not.toBe("no_show");
    expect(attendanceAbsences("he flaked on his exam")).toEqual({ self: false, other: false });
  });
});
