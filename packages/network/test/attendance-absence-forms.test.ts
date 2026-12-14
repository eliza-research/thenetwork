import { describe, expect, test } from "vitest";
import { attendanceAbsences, groupFeedbackAbsence } from "../src/reports.ts";

const attendees = [
  { id: "b", names: ["Ben", "Ben Ito"] },
  { id: "c", names: ["Cara", "Cara Li"] },
];

describe("named absence in a group check-in", () => {
  test.each([
    ["Ben wasn't there.", ["b"]],
    ["Ben was not present.", ["b"]],
    ["Ben was absent.", ["b"]],
    ["Ben was missing.", ["b"]],
    ["Ben and Cara weren't there.", ["b", "c"]],
    ["Cara came. Ben wasn't there.", ["b"]],
  ])("reads %j as missing %j", (text, missing) => {
    expect(attendanceAbsences(text)).toEqual({ self: false, other: true });
    expect(groupFeedbackAbsence(text, attendees)).toEqual(missing);
  });

  test.each([
    "Ben was missing his keys.",
    "Ben was absent-minded.",
    "Ben was not absent.",
  ])("does not read %j as an absence", (text) => {
    expect(attendanceAbsences(text)).toEqual({ self: false, other: false });
    expect(groupFeedbackAbsence(text, attendees)).toEqual([]);
  });

  test("reads a first-person absence as self, not other", () => {
    expect(attendanceAbsences("I wasn't there.")).toEqual({ self: true, other: false });
    expect(attendanceAbsences("We were absent.")).toEqual({ self: true, other: false });
  });
});
