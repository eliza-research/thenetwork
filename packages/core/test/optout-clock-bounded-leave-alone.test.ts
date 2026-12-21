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
