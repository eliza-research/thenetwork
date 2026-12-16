import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-rule", () => {
  test("db-migration-drop-rule", () => {
    expect(() => assertMigrationTextAllowed("drop rule r on t", "0007_sample")).toThrow(/drops a rule/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
