import { describe, expect, test } from "vitest";
import { normalizeSliceQuery, parseAnalyticsFilter } from "../src/analytics.ts";

describe("analytics window order", () => {
  test("a window stated backwards reads as the span it names", () => {
    const f = parseAnalyticsFilter(new URL("https://console.example/?fromMs=2000&toMs=1000"), "ntwrk" as never);
    expect(f.fromMs).toBe(1000);
    expect(f.toMs).toBe(2000);
    const raw = { filter: { fromMs: 2000, toMs: 1000 } };
    const q = normalizeSliceQuery(raw, "ntwrk" as never);
    expect(q.ok && q.query.filter?.fromMs).toBe(1000);
    expect(q.ok && q.query.filter?.toMs).toBe(2000);
    expect(raw.filter).toEqual({ fromMs: 2000, toMs: 1000 });
  });
  test("an ordered or one-sided window is unchanged", () => {
    const f = parseAnalyticsFilter(new URL("https://console.example/?fromMs=1000&toMs=2000"), "ntwrk" as never);
    expect([f.fromMs, f.toMs]).toEqual([1000, 2000]);
    const one = parseAnalyticsFilter(new URL("https://console.example/?fromMs=1000"), "ntwrk" as never);
    expect([one.fromMs, one.toMs]).toEqual([1000, undefined]);
  });
});
