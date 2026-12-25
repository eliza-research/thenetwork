import { describe, expect, test } from "vitest";
import { validateReadOnlyAnalyticsSql } from "../src/analytics.ts";

describe("analytics SQL guard: WINDOW names are not CTEs", () => {
  test("a WINDOW clause cannot register a fake CTE for a non-allowlisted table", () => {
    expect(validateReadOnlyAnalyticsSql(
      "SELECT count(*) OVER members FROM analytics.funnel_daily JOIN members ON true WINDOW a AS (), members AS ()",
    ).ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql(
      "SELECT * FROM analytics.funnel_daily JOIN has_any_column_privilege('network.members', 'select') AS p(ok) ON true WINDOW a AS (), has_any_column_privilege AS ()",
    ).ok).toBe(false);
  });

  test("catalog-probe privilege functions stay blocked", () => {
    expect(validateReadOnlyAnalyticsSql(
      "SELECT has_any_column_privilege('network.members', 'select') FROM analytics.funnel_daily",
    ).ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql(
      "SELECT has_sequence_privilege('network.members_id_seq', 'usage') FROM analytics.funnel_daily",
    ).ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql(
      "SELECT has_parameter_privilege('work_mem', 'set') FROM analytics.funnel_daily",
    ).ok).toBe(false);
  });

  test("a plain WINDOW clause and real CTEs remain allowed", () => {
    expect(validateReadOnlyAnalyticsSql(
      "SELECT count(*) OVER w FROM analytics.funnel_daily WINDOW w AS ()",
    ).ok).toBe(true);
    expect(validateReadOnlyAnalyticsSql(
      "WITH x AS (SELECT * FROM analytics.funnel_daily), y AS (SELECT * FROM x) SELECT * FROM y",
    ).ok).toBe(true);
    expect(validateReadOnlyAnalyticsSql(
      "SELECT * FROM (WITH x AS (SELECT * FROM analytics.funnel_daily) SELECT * FROM x) s",
    ).ok).toBe(true);
  });
});
