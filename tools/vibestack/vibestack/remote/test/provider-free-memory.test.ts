import { describe, expect, it } from "vitest";
import { freeMemoryBytes } from "../provider.ts";

describe("freeMemoryBytes", () => {
  it("reads the MemAvailable KiB count as bytes", () => {
    expect(freeMemoryBytes(0, "8000000\n")).toBe(8_000_000 * 1024);
    expect(freeMemoryBytes(0, Buffer.from(" 1024 "))).toBe(1024 * 1024);
  });

  it("a garbled or empty probe reply is unknown (-1), never NaN or a false zero", () => {
    // A NaN poisons the Math.max that picks the roomiest box, so the first box wins whatever the rest report.
    expect(freeMemoryBytes(0, "not-a-number\n")).toBe(-1);
    expect(freeMemoryBytes(0, "")).toBe(-1);
    expect(freeMemoryBytes(0, "-5")).toBe(-1);
    expect(freeMemoryBytes(1, "8000000")).toBe(-1);
  });
});
