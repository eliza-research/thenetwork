import { describe, expect, test } from "vitest";
import { readClockBoundedRefusal } from "../src/replies.ts";

describe("readClockBoundedRefusal spelled hours", () => {
  test("a spelled hour with a meridiem reads like its digits", () => {
    expect(readClockBoundedRefusal("don't text me after nine pm")).toEqual({ kind: "save", start: 21 });
    expect(readClockBoundedRefusal("don't text me after 9 pm")).toEqual({ kind: "save", start: 21 });
    expect(readClockBoundedRefusal("don't text me after nine thirty pm")).toEqual({ kind: "save", start: 21.5 });
    expect(readClockBoundedRefusal("don't text me before seven am")).toEqual({ kind: "save", end: 7 });
  });

  test("an unbounded refusal still does not read as clock-bounded", () => {
    expect(readClockBoundedRefusal("don't text me")).toBeUndefined();
    expect(readClockBoundedRefusal("don't text me after lunch")).toBeUndefined();
  });
});
