import { describe, expect, test } from "vitest";
import { attendanceAbsences, reportKindOf } from "../src/reports.ts";

describe("punctuality statements are not no-shows", () => {
  test.each([
    "He never showed up late.",
    "I never showed up late.",
    "He did not show up on time.",
    "He never came on time.",
    "She never arrived late.",
    "He never turned up late.",
    "He never showed up early.",
    "He never came in time.",
    "He never showed up very late.",
    "He never arrived so late.",
    "He never showed up quite late.",
    "He never showed up on-time.",
    "He never showed up in-time.",
    "I never showed up very late.",
  ])("does not read %j as an absence", (text) => {
    expect(attendanceAbsences(text)).toEqual({ self: false, other: false });
    expect(reportKindOf(text)).not.toBe("no_show");
  });

  test.each([
    "He never showed up.",
    "He never showed up",
    "He never showed up at all.",
    "He never showed up lately.",
    "He didn't show up.",
    "He did not come.",
    "He no-showed.",
  ])("still reads %j as an absence", (text) => {
    expect(attendanceAbsences(text).other).toBe(true);
    expect(reportKindOf(text)).toBe("no_show");
  });

  test("a first-person punctuality statement is not a self no-show", () => {
    expect(attendanceAbsences("I never showed up late.")).toEqual({ self: false, other: false });
  });
});
