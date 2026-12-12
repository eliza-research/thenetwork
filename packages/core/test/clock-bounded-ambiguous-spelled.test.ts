import { describe, expect, test } from "vitest";
import { readClockBoundedRefusal } from "../src/replies.ts";

describe("readClockBoundedRefusal ambiguous spelled hours", () => {
  test("a spelled hour with no meridiem asks, like its digits", () => {
    expect(readClockBoundedRefusal("don't text me after nine")).toEqual({ kind: "ask", scoped: false });
    expect(readClockBoundedRefusal("don't text me after 9")).toEqual({ kind: "ask", scoped: false });
    expect(readClockBoundedRefusal("don't text me before seven")).toEqual({ kind: "ask", scoped: false });
    expect(readClockBoundedRefusal("don't text me after nine thirty")).toEqual({ kind: "ask", scoped: false });
    expect(readClockBoundedRefusal("don't text me after nine or before seven")).toEqual({ kind: "ask", scoped: false });
    expect(readClockBoundedRefusal("stop receiving texts after nine")).toEqual({ kind: "ask", scoped: false });
  });

  test("a non-clock tail still does not read as clock-bounded", () => {
    expect(readClockBoundedRefusal("don't text me")).toBeUndefined();
    expect(readClockBoundedRefusal("don't text me after lunch")).toBeUndefined();
  });
});
