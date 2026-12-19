import { describe, expect, test } from "vitest";
import { scopeAnalyticsSqlToApp, validateReadOnlyAnalyticsSql } from "../src/analytics.ts";

describe("validateReadOnlyAnalyticsSql scoped CTE names", () => {
  test("a user CTE named like an injected scoped alias gets the reserved-name error", () => {
    for (const alias of ["_obs_funnel_daily", "_obs_outreach_hourly", "_obs_site_events", "_obs_trajectory_manifests"]) {
      const sql = `WITH ${alias} AS (SELECT * FROM analytics.funnel_daily) SELECT * FROM ${alias}`;
      const res = validateReadOnlyAnalyticsSql(sql);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toContain(`Reserved scoped analytics alias "${alias}"`);
    }
    // The ordinary path still validates and scopes to the injected alias exactly once.
    const ok = validateReadOnlyAnalyticsSql("WITH c AS (SELECT * FROM analytics.funnel_daily) SELECT * FROM c");
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      const scoped = scopeAnalyticsSqlToApp(ok.sql, "ntwrk");
      expect(scoped.match(/_obs_funnel_daily AS/g)).toHaveLength(1);
    }
  });
});
