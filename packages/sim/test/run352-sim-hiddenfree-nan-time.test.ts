import { describe, expect, test } from "vitest";
import { hiddenFree } from "../src/agent/availability.ts";

describe("sim-hiddenfree-nan-time", () => {
  test("sim-hiddenfree-nan-time", () => {
    { const p = { id: "m1", homeCity: "nyc", routine: { wake: 7, sleep: 23, busyBlocks: [], freeEvenings: [0, 1, 2, 3, 4, 5, 6] } }; expect(hiddenFree(p as never, Number.NaN, 1)).toBe(false); expect(hiddenFree(p as never, Number.POSITIVE_INFINITY, 1)).toBe(false); }
    { const p = { id: "m1", homeCity: "nyc", routine: { wake: 7, sleep: 23, busyBlocks: [], freeEvenings: [0, 1, 2, 3, 4, 5, 6] } }; expect(typeof hiddenFree(p as never, Date.UTC(2026, 9, 5, 23), 1)).toBe("boolean"); }
  });
});
