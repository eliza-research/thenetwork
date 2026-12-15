import { describe, expect, test } from "vitest";
import { localMinutes } from "../src/quiet-hours.ts";

describe("bloo-local-minutes-padded-tz", () => {
  test("bloo-local-minutes-padded-tz", () => {
    const ms = Date.UTC(2026, 0, 1, 17, 30);
    expect(localMinutes(ms, " America/New_York ")).toBe(localMinutes(ms, "America/New_York"));
    expect(localMinutes(ms, "America/New_York")).toBe(12 * 60 + 30);
  });
});
