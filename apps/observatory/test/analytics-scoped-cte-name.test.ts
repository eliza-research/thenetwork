import { describe, expect, test } from "vitest";
import { scopeAnalyticsSqlToApp, validateReadOnlyAnalyticsSql } from "../src/analytics.ts";

describe("validateReadOnlyAnalyticsSql scoped CTE names", () => {
  test("a user CTE named like an injected scoped alias is refused, not collided with", () => {
    for (const alias of ["_obs_funnel_daily", "_obs_outreach_hourly", "_obs_site_events", "_obs_trajectory_manifests"]) {
      const sql = `WITH ${alias} AS (SELECT * FROM analytics.funnel_daily) SELECT * FROM ${alias}`;
      expect(validateReadOnlyAnalyticsSql(sql).ok).toBe(false);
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
