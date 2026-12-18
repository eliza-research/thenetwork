import { describe, expect, test } from "vitest";
import { slaHours } from "../src/apps.ts";

describe("slaHours spec parsing", () => {
  test("an entry with an extra colon segment is a bad entry, not silently truncated", () => {
    expect(() => slaHours("love:6:30")).toThrow(/bad entry/);
  });

  test("well-formed entries still override", () => {
    expect(slaHours("love:6,career:24").love).toBe(6);
    expect(slaHours("love:6,career:24").career).toBe(24);
  });
});
