import { describe, expect, test } from "vitest";
import { scrubSqlRows } from "../src/analytics.ts";

const rows = [{ n: 1 }, { n: 2 }, { n: 3 }];

describe("scrubSqlRows cap", () => {
  test("a negative cap returns no rows, not all but the last", () => {
    const out = scrubSqlRows(rows, -1);
    expect(out.rows).toEqual([]);
    expect(out.truncated).toBe(true);
  });

  test("a NaN cap falls back to the default cap", () => {
    const out = scrubSqlRows(rows, Number.NaN);
    expect(out.rows).toHaveLength(3);
    expect(out.truncated).toBe(false);
  });

  test("an ordinary cap still truncates", () => {
    const out = scrubSqlRows(rows, 2);
    expect(out.rows).toHaveLength(2);
    expect(out.truncated).toBe(true);
  });
});
