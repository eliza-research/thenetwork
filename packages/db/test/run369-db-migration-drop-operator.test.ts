import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-operator", () => {
  test("db-migration-drop-operator", () => {
    expect(() => assertMigrationTextAllowed("drop operator = (int, int)", "0007_sample")).toThrow(/drops an operator/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
