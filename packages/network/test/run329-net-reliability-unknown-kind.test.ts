import { describe, expect, test } from "vitest";
import { recordReliabilityChange } from "../src/member-reliability.ts";

describe("net-reliability-unknown-kind", () => {
  test("net-reliability-unknown-kind", () => {
    expect(() => recordReliabilityChange({} as never, "bogus" as never)).toThrow();
    expect(recordReliabilityChange({ completedSinceLastNoShow: 0 } as never, "clean_attendance").completedSinceLastNoShow).toBe(1);
  });
});
