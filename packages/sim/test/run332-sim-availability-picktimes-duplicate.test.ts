import { describe, expect, test } from "vitest";
import { pickTimes } from "../src/agent/availability.ts";

describe("sim-availability-picktimes-duplicate", () => {
  test("sim-availability-picktimes-duplicate", () => {
    const p = { id: "p1", homeCity: "sf", routine: { wake: 0, sleep: 23, busyBlocks: [], freeEvenings: [0, 1, 2, 3, 4, 5, 6] } } as never; const at = Date.UTC(2026, 9, 6, 1, 0); const options = [{ key: "a", start: at }, { key: "a", start: at }, { key: "b", start: at }]; expect(pickTimes(p, options, "sf", 2, { presentIn: () => true })).toEqual(["a", "b"]);
    const p2 = { id: "p1", homeCity: "sf", routine: { wake: 0, sleep: 23, busyBlocks: [], freeEvenings: [0, 1, 2, 3, 4, 5, 6] } } as never; expect(pickTimes(p2, [], "sf", 2, { presentIn: () => true })).toEqual([]);
  });
});
