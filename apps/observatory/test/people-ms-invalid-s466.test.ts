import { describe, expect, test } from "vitest";
import { ms } from "../src/people.ts";

describe("people ms", () => {
  test("an unreadable stored timestamp is absent, not NaN", () => {
    expect(ms("not-a-date")).toBeUndefined();
    expect(ms(new Date(NaN))).toBeUndefined();
    expect(ms(null)).toBeUndefined();
    expect(ms(undefined)).toBeUndefined();
  });
  test("a real timestamp still converts", () => {
    expect(ms("2026-12-22T00:00:00Z")).toBe(Date.UTC(2026, 11, 22));
  });
});
