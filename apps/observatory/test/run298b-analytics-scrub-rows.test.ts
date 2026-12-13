import { describe, expect, it } from "vitest";
import { scrubSqlRows } from "../src/analytics.ts";

describe("scrubSqlRows maxRows", () => {
  it("clamps negative and fractional limits and defaults non-finite ones", () => {
    const rows = [{ a: 1 }, { a: 2 }, { a: 3 }];
    expect(scrubSqlRows(rows, -1)).toEqual({ columns: [], rows: [], truncated: true });
    expect(scrubSqlRows(rows, 1.9).rows).toHaveLength(1);
    expect(scrubSqlRows(rows, Number.NaN).rows).toHaveLength(3);
    expect(scrubSqlRows(rows, 2)).toEqual({
      columns: ["a"],
      rows: [{ a: 1 }, { a: 2 }],
      truncated: true,
    });
  });
});
