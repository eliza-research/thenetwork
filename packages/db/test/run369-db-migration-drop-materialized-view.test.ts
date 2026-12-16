import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-materialized-view", () => {
  test("db-migration-drop-materialized-view", () => {
    expect(() => assertMigrationTextAllowed("drop materialized view mv", "0007_sample")).toThrow(/drops a materialized view/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
