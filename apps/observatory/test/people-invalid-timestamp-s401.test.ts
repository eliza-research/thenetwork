import { describe, expect, test } from "vitest";
import { ms } from "../src/people.ts";

describe("person timestamps", () => {
  test("an unparseable stored timestamp is absent, not NaN", () => {
    expect(ms("not-a-date")).toBeUndefined();
    expect(ms(new Date(Number.NaN))).toBeUndefined();
    expect(ms(null)).toBeUndefined();
    expect(ms(undefined)).toBeUndefined();
  });
  test("a real timestamp still converts", () => {
    expect(ms("2026-01-02T03:04:05.000Z")).toBe(Date.UTC(2026, 0, 2, 3, 4, 5));
    expect(ms(new Date(0))).toBe(0);
  });
});
