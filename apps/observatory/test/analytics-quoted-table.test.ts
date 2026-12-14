import { describe, expect, test } from "vitest";
import { scopeAnalyticsSqlToApp } from "../src/analytics.ts";

describe("scopeAnalyticsSqlToApp quoted identifiers", () => {
  test("quoted schema and table spellings read from the scoped CTE", () => {
    for (const ref of ['"analytics"."funnel_daily"', '"analytics".funnel_daily', 'analytics."funnel_daily"', "ANALYTICS.FUNNEL_DAILY"]) {
      const scoped = scopeAnalyticsSqlToApp(`SELECT * FROM ${ref}`, "slop");
      expect(scoped).toContain("_obs_funnel_daily AS");
      expect(scoped).toContain("app_id = 'slop'");
      expect(scoped).not.toContain(`FROM ${ref} `);
      expect(scoped.endsWith("FROM _obs_funnel_daily")).toBe(true);
    }
  });

  test("string literals and case-sensitive quoted names are left alone", () => {
    const literal = scopeAnalyticsSqlToApp("SELECT 'analytics.funnel_daily' AS label FROM analytics.funnel_daily", "slop");
    expect(literal).toContain("'analytics.funnel_daily' AS label");
    expect(literal).toContain("_obs_funnel_daily AS");
    expect(scopeAnalyticsSqlToApp('SELECT * FROM "ANALYTICS"."FUNNEL_DAILY"', "slop")).toBe('SELECT * FROM "ANALYTICS"."FUNNEL_DAILY"');
    expect(scopeAnalyticsSqlToApp("SELECT * FROM analytics.other_table", "slop")).toBe("SELECT * FROM analytics.other_table");
  });
});
