import { describe, expect, test } from "vitest";
import { parseOptOut, readClockBoundedRefusal } from "../src/replies.ts";

describe("clock-bounded leave me alone", () => {
  test("a leave me alone refusal bounded by a clock time sets quiet hours", () => {
    expect(readClockBoundedRefusal("leave me alone after 10 pm")).toEqual({ kind: "save", start: 22 });
    expect(readClockBoundedRefusal("leave me alone before 7 am")).toEqual({ kind: "save", end: 7 });
    expect(parseOptOut("leave me alone after 10 pm").match).toBe("none");
  });

  test("an unbounded leave me alone still stops the line", () => {
    expect(readClockBoundedRefusal("leave me alone")).toBeUndefined();
    expect(parseOptOut("leave me alone").match).toBe("likely");
  });

  test("a separate unbounded STOP still stops the line", () => {
    expect(parseOptOut("leave me alone after 10 pm. STOP.").match).toBe("likely");
  });
});

describe("review edges", () => {
  test("reported plea is not a bounded refusal", () => {
    expect(readClockBoundedRefusal("she said don't leave me alone after 10 pm")).toBeUndefined();
    expect(parseOptOut("she said don't leave me alone after 10 pm").match).toBe("none");
    // guard must not suppress a real separate refusal in same message
    expect(parseOptOut("she said don't leave me alone after 10 pm, stop texting me").match).toBe("likely");
  });
  test("variants set quiet hours", () => {
    expect(readClockBoundedRefusal("leave us alone after 10 pm")).toEqual({ kind: "save", start: 22 });
    expect(readClockBoundedRefusal("leave me be after 10 pm")).toEqual({ kind: "save", start: 22 });
    expect(parseOptOut("leave us alone after 10 pm").match).toBe("none");
    expect(parseOptOut("leave me be after 10 pm").match).toBe("none");
  });
  test("comma second bound and repeated head", () => {
    expect(readClockBoundedRefusal("leave me alone after 10 pm, or before 7 am")).toEqual({ kind: "save", start: 22, end: 7 });
    expect(readClockBoundedRefusal("leave me alone after 10 pm, or leave me alone before 7 am")).toEqual({ kind: "save", start: 22, end: 7 });
    expect(readClockBoundedRefusal("leave me alone before 7 am, or after 10 pm")).toEqual({ kind: "save", start: 22, end: 7 });
    expect(readClockBoundedRefusal("leave me alone before 7 am, or leave me alone after 10 pm")).toEqual({ kind: "save", start: 22, end: 7 });
  });
});
