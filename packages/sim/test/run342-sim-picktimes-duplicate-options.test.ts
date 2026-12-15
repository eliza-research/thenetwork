import { describe, expect, test } from "vitest";
import { pickTimes } from "../src/agent/availability.ts";

describe("sim-picktimes-duplicate-options", () => {
  test("sim-picktimes-duplicate-options", () => {
    { const p = { id: "m1", homeCity: "nyc", routine: { wake: 6, sleep: 23, busyBlocks: [], freeEvenings: [0, 1, 2, 3, 4, 5, 6] } } as never; const at = Date.UTC(2026, 9, 5, 22); expect(pickTimes(p, [{ key: "a", start: at }, { key: "a", start: at }], "nyc", 2, { presentIn: () => true })).toEqual(["a"]); }
    { const p = { id: "m1", homeCity: "nyc", routine: { wake: 6, sleep: 23, busyBlocks: [], freeEvenings: [0, 1, 2, 3, 4, 5, 6] } } as never; const at = Date.UTC(2026, 9, 5, 22); expect(pickTimes(p, [{ key: "a", start: at }, { key: "b", start: at }], "nyc", 2, { presentIn: () => true })).toEqual(["a", "b"]); }
    { const p = { id: "m1", homeCity: "nyc", routine: { wake: 6, sleep: 23, busyBlocks: [], freeEvenings: [0, 1, 2, 3, 4, 5, 6] } } as never; const at = Date.UTC(2026, 9, 5, 22); expect(pickTimes(p, [{ key: "a", start: at - 3600000 }, { key: "a", start: at }], "nyc", 2, { presentIn: (_p: never, _c: never, t: number) => t === at })).toEqual(["a"]); }
  });
});
