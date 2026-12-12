import { describe, expect, test } from "vitest";
import { readClockBoundedRefusal } from "../src/replies.ts";

describe("readClockBoundedRefusal Spanish clock bounds", () => {
  test("reads a spelled Spanish hour with its meridiem in words", () => {
    expect(readClockBoundedRefusal("No me escribas después de las nueve de la noche")).toEqual({ kind: "save", start: 21 });
    expect(readClockBoundedRefusal("No me escribas antes de la una de la tarde")).toEqual({ kind: "save", end: 13 });
    expect(readClockBoundedRefusal("No me escribas después de las nueve y media de la noche")).toEqual({ kind: "save", start: 21.5 });
    expect(readClockBoundedRefusal("No me escribas antes de las ocho de la mañana")).toEqual({ kind: "save", end: 8 });
    expect(readClockBoundedRefusal("No me escribas después de las doce de la noche")).toEqual({ kind: "save", start: 0 });
    expect(readClockBoundedRefusal("No me escribas antes de las doce del mediodía")).toEqual({ kind: "save", end: 12 });
  });

  test("reads a digit Spanish hour with its meridiem in words, like the pm form", () => {
    expect(readClockBoundedRefusal("No me escribas después de las 9 de la noche")).toEqual({ kind: "save", start: 21 });
    expect(readClockBoundedRefusal("Don't text me after 9pm")).toEqual({ kind: "save", start: 21 });
  });

  test("a spelled hour with no meridiem asks, like the bare digit", () => {
    expect(readClockBoundedRefusal("No me escribas después de las nueve")).toEqual({ kind: "ask", scoped: false });
  });

  test("an out-of-range hour or a non-meridiem tail stays unread as a bound", () => {
    expect(readClockBoundedRefusal("No me escribas después de las trece de la noche")).toBeUndefined();
    expect(readClockBoundedRefusal("No me escribas después de las nueve de la luna")).toBeUndefined();
  });
});
