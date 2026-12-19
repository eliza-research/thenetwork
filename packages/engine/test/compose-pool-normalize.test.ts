import { describe, expect, test } from "vitest";
import { normalizeComposePool } from "../src/group.ts";

describe("normalizeComposePool", () => {
  test("duplicate pool ids collapse, keeping the strongest finite affinity", () => {
    expect(normalizeComposePool([
      { id: "a", affinity: 0.9 }, { id: "a", affinity: Number.NaN },
      { id: "b", affinity: 0.5 }, { id: "b", affinity: 0.5 },
    ] as never)).toEqual([{ id: "a", affinity: 0.9 }, { id: "b", affinity: 0.5 }]);
  });
  test("non-finite affinity never reaches ranking as NaN", () => {
    const out = normalizeComposePool([
      { id: "a", affinity: Number.NaN }, { id: "b", affinity: Number.POSITIVE_INFINITY },
    ] as never);
    expect(out).toEqual([{ id: "a", affinity: 0 }, { id: "b", affinity: 0 }]);
    expect(out.every(p => Number.isFinite(p.affinity))).toBe(true);
  });
});
