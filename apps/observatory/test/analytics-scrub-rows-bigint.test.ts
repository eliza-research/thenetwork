import { describe, expect, test } from "vitest";
import { scrubSqlRows } from "../src/analytics.ts";

describe("scrubSqlRows unserialisable cells", () => {
  test("a bigint or circular cell is masked as text instead of throwing the export away", () => {
    const circular: Record<string, unknown> = { note: "loop" };
    circular.self = circular;
    const out = scrubSqlRows([{ total: 10n, meta: circular, plain: "ok" }]);
    expect(out.columns).toEqual(["total", "meta", "plain"]);
    expect(out.rows[0]).toMatchObject({ total: "10", plain: "ok" });
    expect(typeof out.rows[0]!.meta).toBe("string");
  });
});
