import { describe, expect, test } from "vitest";
import { validateReadOnlySql } from "../src/components/console/SliceExplorer.tsx";

describe("validateReadOnlySql", () => {
  test("SELECT INTO and locking reads are writes, not read-only queries", () => {
    expect(validateReadOnlySql("SELECT * INTO copy FROM events")).toMatch(/blocked/);
    expect(validateReadOnlySql("WITH x AS (SELECT 1) SELECT * INTO copy FROM x")).toMatch(/blocked/);
    expect(validateReadOnlySql("SELECT * FROM events FOR UPDATE")).toMatch(/blocked/);
    expect(validateReadOnlySql("select * from events for share")).toMatch(/blocked/);
  });

  test("ordinary read-only queries still pass", () => {
    expect(validateReadOnlySql("SELECT day, count(*) FROM events GROUP BY 1")).toBeNull();
    expect(validateReadOnlySql("WITH x AS (SELECT 1 AS n) SELECT n FROM x;")).toBeNull();
  });
});
