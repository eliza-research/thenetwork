import { describe, expect, test } from "vitest";
import { validateReadOnlyAnalyticsSql } from "../src/analytics.ts";

describe("guarded analytics SQL row locking", () => {
  test("FOR SHARE and FOR KEY SHARE are refused", () => {
    expect(validateReadOnlyAnalyticsSql("SELECT day FROM analytics.funnel_daily FOR SHARE").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT day FROM analytics.funnel_daily FOR KEY SHARE").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("SELECT day FROM analytics.funnel_daily FOR NO KEY UPDATE").ok).toBe(false);
    expect(validateReadOnlyAnalyticsSql("select day from analytics.funnel_daily for share of funnel_daily nowait").ok).toBe(false);
  });
  test("a plain select, a share column and the words in a literal still pass", () => {
    expect(validateReadOnlyAnalyticsSql("SELECT day, event_count FROM analytics.funnel_daily").ok).toBe(true);
    expect(validateReadOnlyAnalyticsSql("SELECT share FROM analytics.funnel_daily").ok).toBe(true);
    expect(validateReadOnlyAnalyticsSql("SELECT day FROM analytics.funnel_daily WHERE app_id = 'for share'").ok).toBe(true);
  });
});
