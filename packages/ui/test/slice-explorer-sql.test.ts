import { describe, expect, it } from "vitest";
import { validateReadOnlySql } from "../src/components/console/SliceExplorer.tsx";

describe("validateReadOnlySql", () => {
  it("blocks SELECT ... INTO, which creates a table in PostgreSQL", () => {
    expect(validateReadOnlySql("SELECT * INTO backup_events FROM analytics_events")).toMatch(/Write statements are blocked/);
    expect(validateReadOnlySql("SELECT * INTO TEMP TABLE backup_events FROM analytics_events")).toMatch(/Write statements are blocked/);
  });

  it("still allows an ordinary read-only SELECT", () => {
    expect(validateReadOnlySql("SELECT day FROM analytics_events LIMIT 50")).toBeNull();
  });
});
