import { describe, expect, test } from "vitest";
import { isQuietAt, localMinutes } from "../src/quiet-hours.ts";

describe("bloo-quiet-padded-timezone", () => {
  test("bloo-quiet-padded-timezone", () => {
    const ms = Date.UTC(2026, 0, 15, 12, 0);
    expect(localMinutes(ms, " America/New_York ")).toBe(localMinutes(ms, "America/New_York"));
    expect(isQuietAt(ms, " America/New_York ")).toBe(isQuietAt(ms, "America/New_York"));
  });
});
