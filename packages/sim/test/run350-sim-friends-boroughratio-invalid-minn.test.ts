import { describe, expect, test } from "vitest";
import { boroughRatio } from "../src/apps/friends/gates.ts";

describe("sim-friends-boroughratio-invalid-minn", () => {
  test("sim-friends-boroughratio-invalid-minn", () => {
    { const r = boroughRatio([], NaN); expect(Number.isNaN(r.min)).toBe(true); expect(r.worst).toBe(""); expect(Number.isNaN(boroughRatio([], -1).min)).toBe(true); }
    { const r = boroughRatio([], 30); expect(Number.isNaN(r.min)).toBe(true); expect(r.worst).toBe(""); }
  });
});
