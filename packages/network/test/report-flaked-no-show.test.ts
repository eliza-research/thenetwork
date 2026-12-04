import { expect, test } from "vitest";
import { attendanceAbsences, checkInReport, groupFeedbackAbsence, reportKindOf } from "../src/reports.ts";

test("flaked/bailed on me reads as a no-show report", () => {
  for (const text of ["She flaked on me.", "He bailed on me.", "She flaked out on us."]) {
    expect(attendanceAbsences(text), text).toEqual({ self: false, other: true });
    expect(reportKindOf(text), text).toBe("no_show");
    expect(checkInReport(text), text).toBe("no_show");
  }
  expect(groupFeedbackAbsence("Ben flaked on me.", [{ id: "b" as never, names: ["Ben", "Ben Ito"] }])).toEqual(["b"]);
  for (const text of ["I flaked on him.", "He didn't flake on me.", "She bailed on the plan.", "He bailed me out."]) {
    expect(attendanceAbsences(text).other, text).toBe(false);
  }
});
