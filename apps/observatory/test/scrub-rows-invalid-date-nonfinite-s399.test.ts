import { describe, expect, test } from "vitest";
import { scrubSqlRows } from "../src/analytics.ts";

describe("scrubSqlRows invalid cells", () => {
  test("an invalid Date or non-finite number is null, not a crash or a phantom value", () => {
    const out = scrubSqlRows([{ at: new Date(Number.NaN), ratio: Number.POSITIVE_INFINITY, score: Number.NaN, ok: 1.5, when: new Date(Date.UTC(2026, 0, 1)) }]);
    expect(out.rows[0]).toEqual({ at: null, ratio: null, score: null, ok: 1.5, when: "2026-01-01T00:00:00.000Z" });
  });
});
