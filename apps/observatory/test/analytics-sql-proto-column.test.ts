import { describe, expect, test } from "vitest";
import { exportAnalyticsPayload, scrubSqlRows } from "../src/analytics.ts";

describe("scrubSqlRows __proto__ column", () => {
  test("a column named __proto__ keeps its value in the scrubbed rows", () => {
    // A legal SQL alias: select 1 as "__proto__". JSON.parse gives the row
    // an own property, like the database driver's row object does.
    const rows = [JSON.parse('{"__proto__": 1, "n": 2}'), JSON.parse('{"__proto__": "x", "n": 3}')];
    const result = scrubSqlRows(rows);
    expect(result.columns).toEqual(["__proto__", "n"]);
    expect(Object.hasOwn(result.rows[0]!, "__proto__")).toBe(true);
    expect(result.rows[0]!["__proto__"]).toBe(1);
    expect(result.rows[1]!["__proto__"]).toBe("x");
    expect(JSON.stringify(result.rows)).toBe('[{"__proto__":1,"n":2},{"__proto__":"x","n":3}]');
    // The CSV export reads the same value instead of Object.prototype.
    expect(exportAnalyticsPayload(result, "csv").body).toBe("__proto__,n\n1,2\nx,3");
  });
});
