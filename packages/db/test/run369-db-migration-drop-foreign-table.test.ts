import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-foreign-table", () => {
  test("db-migration-drop-foreign-table", () => {
    expect(() => assertMigrationTextAllowed("drop foreign table ft", "0007_sample")).toThrow(/drops a foreign table/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
