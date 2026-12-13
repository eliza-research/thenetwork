import { describe, expect, test } from "vitest";
import { ALLOWED_ANALYTICS_SQL_TABLES } from "../src/analytics.ts";

describe("allowed analytics SQL tables are immutable", () => {
  test("new tables cannot be allowlisted through the export", () => {
    expect(() => (ALLOWED_ANALYTICS_SQL_TABLES as Set<string>).add("public.members")).toThrow();
    expect(() => (ALLOWED_ANALYTICS_SQL_TABLES as Set<string>).delete("analytics.funnel_daily")).toThrow();
    expect(ALLOWED_ANALYTICS_SQL_TABLES.has("public.members")).toBe(false);
    expect(ALLOWED_ANALYTICS_SQL_TABLES.has("analytics.funnel_daily")).toBe(true);
  });
});
