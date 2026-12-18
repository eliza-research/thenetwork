import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-policy", () => {
  test("db-migration-drop-policy", () => {
    expect(() => assertMigrationTextAllowed("drop policy p on t", "0007_sample")).toThrow(/drops a policy/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("drop/**/policy p on t", "0007_sample")).toThrow(/drops a policy/);
    expect(() => assertMigrationTextAllowed("drop --c\npolicy p on t", "0007_sample")).toThrow(/drops a policy/);
    expect(() => assertMigrationTextAllowed("-- drop policy p on t\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("select 'drop policy p on t'", "0007_sample")).not.toThrow();
  });
});
