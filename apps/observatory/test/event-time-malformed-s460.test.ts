import { describe, expect, test } from "vitest";
import { toMs } from "../src/events.ts";

describe("toMs with a malformed event time", () => {
  test("an unparseable or non-finite time reads as the epoch, not NaN or Infinity", () => {
    for (const bad of ["garbage", "", Number.NaN, Number.POSITIVE_INFINITY, null, true, {}, new Date("garbage")]) {
      expect(toMs(bad as never), String(bad)).toBe(0);
    }
  });
  test("a real time still reads as itself", () => {
    expect(toMs(1_700_000_000_000)).toBe(1_700_000_000_000);
    expect(toMs("2026-12-21T00:00:00.000Z")).toBe(Date.UTC(2026, 11, 21));
    expect(toMs(new Date(1_700_000_000_000))).toBe(1_700_000_000_000);
  });
});
