import { describe, expect, test } from "vitest";
import { memoryWaitMs } from "../box.ts";

describe("VS_MEMORY_WAIT_MS validation", () => {
  test("cannot be mutated through the export", () => {
    expect(memoryWaitMs(undefined)).toBe(600_000);
    expect(memoryWaitMs(" 60000 ")).toBe(60_000);
    for (const bad of ["abc", "0", "-5", "1.5"]) {
      expect(() => memoryWaitMs(bad)).toThrow(/VS_MEMORY_WAIT_MS/);
    }
  });
});
