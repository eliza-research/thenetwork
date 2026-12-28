import { describe, expect, test } from "vitest";
import { parseStateWindowInstant } from "../service/service.ts";

describe("parseStateWindowInstant", () => {
  test("accepts null and canonical RFC 3339 instants with Z or valid timezone offsets", () => {
    expect(parseStateWindowInstant(null)).toBeNull();
    expect(parseStateWindowInstant("2026-05-10T10:30:00Z")).toBe("2026-05-10T10:30:00.000Z");
    expect(parseStateWindowInstant("2026-05-10T10:30Z")).toBe("2026-05-10T10:30:00.000Z");
    expect(parseStateWindowInstant("2026-05-10T10:30:00.123456Z")).toBe("2026-05-10T10:30:00.123Z");
    expect(parseStateWindowInstant("2026-05-10T10:30:00-04:00")).toBe("2026-05-10T14:30:00.000Z");
    expect(parseStateWindowInstant("2028-02-29T23:59:59+14:00")).toBe("2028-02-29T09:59:59.000Z");
    expect(parseStateWindowInstant("2000-02-29T00:00:00Z")).toBe("2000-02-29T00:00:00.000Z");
  });

  test("rejects impossible Gregorian dates, hour-24 clocks, out-of-range offsets, and unanchored input", () => {
    for (const bad of [
      "2026-02-29T10:00:00Z",
      "2026-02-30T10:00:00Z",
      "2026-04-31T10:00:00Z",
      "2100-02-29T10:00:00Z",
      "2026-00-10T10:00:00Z",
      "2026-13-01T10:00:00Z",
      "2026-05-10T24:00:00Z",
      "2026-05-10T10:60:00Z",
      "2026-05-10T10:00:60Z",
      "2026-05-10T10:00:00+14:01",
      "2026-05-10T10:00:00+25:00",
      "2026-05-10T10:00:00-05:60",
      "2026-05-10T10:00:00",
      "2026-05-10",
      "2026-05-10T10:00:00.Z",
      "prefix 2026-05-10T10:00:00Z",
      " 2026-05-10T10:00:00Z",
      "",
      12345,
      undefined,
    ]) {
      expect(parseStateWindowInstant(bad)).toBeUndefined();
    }
  });
});
