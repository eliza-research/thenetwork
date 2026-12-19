import { expect, test } from "vitest";
import { feedbackOf } from "../src/classify.ts";
import { attendanceAbsences, reportKindOf } from "../src/reports.ts";

test("a punctuality statement is not an absence", () => {
  for (const body of [
    "He never showed up late.",
    "He never came on time.",
    "He did not show up on time.",
    "She never arrived late.",
  ]) {
    expect(attendanceAbsences(body), body).toEqual({ self: false, other: false });
    expect(reportKindOf(body), body).not.toBe("no_show");
    expect(feedbackOf(body).otherNoShow, body).toBe(false);
  }
  expect(attendanceAbsences("I never showed up late.")).toEqual({ self: false, other: false });
  expect(feedbackOf("I never showed up late.").selfNoShow).toBe(false);
});

test("a plain absence still reads as an absence", () => {
  expect(attendanceAbsences("He never showed up.")).toEqual({ self: false, other: true });
  expect(reportKindOf("He never showed up.")).toBe("no_show");
  expect(attendanceAbsences("I did not show up.")).toEqual({ self: true, other: false });
});
