import { describe, expect, it } from "vitest";
import { attendanceAbsences, checkInReport } from "../src/reports.ts";

describe("missed meeting bail out", () => {
  it("reads had to bail out on me/us as a counterpart no-show", () => {
    expect(attendanceAbsences("He had to bail out on me.")).toEqual({ self: false, other: true });
    expect(attendanceAbsences("She had to bail out on us.")).toEqual({ self: false, other: true });
    expect(checkInReport("He had to bail out on me.")).toBe("no_show");
    expect(checkInReport("She had to bail out on us.")).toBe("no_show");
  });

  it("reads had to bail out as a first-person absence", () => {
    expect(attendanceAbsences("I had to bail out.")).toEqual({ self: true, other: false });
    expect(attendanceAbsences("We had to bail out.")).toEqual({ self: true, other: false });
    expect(attendanceAbsences("Sorry, I had to bail out.")).toEqual({ self: true, other: false });
  });

  it("keeps bare had to bail as it was", () => {
    expect(attendanceAbsences("She had to bail.")).toEqual({ self: false, other: true });
    expect(attendanceAbsences("I had to bail.")).toEqual({ self: true, other: false });
    expect(attendanceAbsences("He had to bail on me.")).toEqual({ self: false, other: true });
    expect(checkInReport("He had to bail on me.")).toBe("no_show");
  });

  it("does not read bail out as a rescue as an absence", () => {
    expect(attendanceAbsences("I had to bail out my brother.")).toEqual({ self: false, other: false });
    expect(attendanceAbsences("He had to bail him out.")).toEqual({ self: false, other: false });
    expect(attendanceAbsences("I had to bail out the company.")).toEqual({ self: false, other: false });
    expect(attendanceAbsences("She had to bail out her startup.")).toEqual({ self: false, other: false });
    expect(attendanceAbsences("He had to bail out on the meeting.")).toEqual({ self: false, other: false });
    expect(attendanceAbsences("He had to bail out on him.")).toEqual({ self: false, other: false });
    expect(checkInReport("I had to bail out my brother.")).toBeUndefined();
  });
});
