import { describe, expect, test } from "vitest";
import { hiddenFree } from "../src/agent/availability.ts";

describe("sim-availability-overnight-busy", () => {
  test("sim-availability-overnight-busy", () => {
    const p = { id: "p1", homeCity: "sf", routine: { wake: 0, sleep: 23, busyBlocks: [[22, 6]], freeEvenings: [] } } as never;
    expect(hiddenFree(p, Date.UTC(2026, 9, 5, 12, 0), 2)).toBe(false);
  });
});
