import { describe, expect, it } from "vitest";
import { normalizeSliceQuery } from "../src/analytics.ts";

const query = (filter: Record<string, unknown>) => normalizeSliceQuery({
  metric: "verified_signups",
  filter,
}, "ntwrk");

describe("normalizeSliceQuery time bounds", () => {
  it("refuses negative and inverted bounds", () => {
    expect(query({ fromMs: -1 })).toEqual({
      ok: false,
      error: "fromMs and toMs must be non-negative and fromMs must not exceed toMs",
    });
    expect(query({ toMs: -1 }).ok).toBe(false);
    expect(query({ fromMs: 2000, toMs: 1000 }).ok).toBe(false);
  });

  it("keeps ordinary, equal, zero, and absent bounds", () => {
    const ordinary = query({ fromMs: 1000, toMs: 2000 });
    expect(ordinary.ok && ordinary.query.filter).toMatchObject({ fromMs: 1000, toMs: 2000 });

    const equal = query({ fromMs: 1000, toMs: 1000 });
    expect(equal.ok && equal.query.filter).toMatchObject({ fromMs: 1000, toMs: 1000 });

    const zero = query({ fromMs: 0, toMs: 0 });
    expect(zero.ok && zero.query.filter).toMatchObject({ fromMs: 0, toMs: 0 });

    const absent = query({ fromMs: Number.NaN, toMs: Number.POSITIVE_INFINITY });
    expect(absent.ok && absent.query.filter).toEqual({ appId: "ntwrk" });
  });
});
