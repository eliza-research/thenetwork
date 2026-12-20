import { describe, expect, test } from "vitest";
import { validateReadOnlyAnalyticsSql } from "../src/analytics.ts";

describe("analytics SQL guard: CTE names are only visible in their own query scope", () => {
  test("a CTE defined inside a subquery does not exempt a same-named table outside it", () => {
    expect(validateReadOnlyAnalyticsSql(
      "SELECT * FROM (WITH members AS (SELECT * FROM analytics.funnel_daily) SELECT * FROM members) t JOIN members m ON true",
    ).ok).toBe(false);
  });

  test("a CTE named like a pg_catalog function does not exempt calling that function outside the subquery", () => {
    expect(validateReadOnlyAnalyticsSql(
      "SELECT * FROM (WITH has_any_column_privilege AS (SELECT * FROM analytics.funnel_daily) SELECT * FROM has_any_column_privilege) t JOIN has_any_column_privilege('network.members', 'select') AS p(ok) ON true",
    ).ok).toBe(false);
  });

  test("a CTE defined in one sibling subquery is not visible in the next", () => {
    expect(validateReadOnlyAnalyticsSql(
      "SELECT * FROM (WITH c AS (SELECT * FROM analytics.funnel_daily) SELECT * FROM c) a JOIN (SELECT * FROM c) b ON true",
    ).ok).toBe(false);
  });

  test("a top-level CTE still exempts its own references", () => {
    expect(validateReadOnlyAnalyticsSql(
      "WITH c AS (SELECT day, event_count FROM analytics.funnel_daily) SELECT * FROM c",
    ).ok).toBe(true);
  });

  test("a top-level CTE is visible from a nested subquery of the main query", () => {
    expect(validateReadOnlyAnalyticsSql(
      "WITH c AS (SELECT * FROM analytics.funnel_daily) SELECT * FROM (SELECT * FROM c) t",
    ).ok).toBe(true);
  });

  test("a later CTE may reference an earlier one, and a recursive CTE may reference itself", () => {
    expect(validateReadOnlyAnalyticsSql(
      "WITH a AS (SELECT * FROM analytics.funnel_daily), b AS (SELECT * FROM a) SELECT * FROM b",
    ).ok).toBe(true);
    expect(validateReadOnlyAnalyticsSql(
      "WITH RECURSIVE c AS (SELECT * FROM analytics.funnel_daily UNION ALL SELECT * FROM c) SELECT * FROM c",
    ).ok).toBe(true);
  });

  test("a MATERIALIZED CTE registers like a plain one", () => {
    expect(validateReadOnlyAnalyticsSql(
      "WITH c AS MATERIALIZED (SELECT * FROM analytics.funnel_daily) SELECT * FROM c",
    ).ok).toBe(true);
  });
});
