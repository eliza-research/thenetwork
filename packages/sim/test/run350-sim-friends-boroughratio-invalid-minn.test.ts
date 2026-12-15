import { describe, expect, test } from "vitest";
import { boroughRatio } from "../src/apps/friends/gates.ts";

describe("sim-friends-boroughratio-invalid-minn", () => {
  test("sim-friends-boroughratio-invalid-minn", () => {
    { const r = boroughRatio([], NaN); expect(Number.isNaN(r.min)).toBe(true); expect(r.worst).toBe(""); expect(Number.isNaN(boroughRatio([], -1).min)).toBe(true); }
    { const r = boroughRatio([], 30); expect(Number.isNaN(r.min)).toBe(true); expect(r.worst).toBe(""); }
    { const p = [{ v14: 0.5, v14ByBorough: { Manhattan: { n: 40, v14: 0.25 } } }] as never; const ok = boroughRatio(p, 30); expect(ok.min).toBe(0.5); expect(ok.worst).toBe("Manhattan"); const bad = boroughRatio(p, NaN); expect(Number.isNaN(bad.min)).toBe(true); expect(bad.worst).toBe(""); }
  });
});
