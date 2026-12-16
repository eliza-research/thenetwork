import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-operator", () => {
  test("db-migration-drop-operator", () => {
    expect(() => assertMigrationTextAllowed("drop operator = (int, int)", "0007_sample")).toThrow(/drops an operator/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("drop /* reviewed */ operator = (int, int)", "0007_sample")).toThrow(/drops an operator/);
    expect(() => assertMigrationTextAllowed("drop -- reviewed\noperator = (int, int)", "0007_sample")).toThrow(/drops an operator/);
    expect(() => assertMigrationTextAllowed("-- drop operator\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('drop operator')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("do $$ begin raise notice 'drop operator'; end $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("drop aggregate agg(int)", "0007_sample")).toThrow(/drops an aggregate/);
    expect(() => assertMigrationTextAllowed("drop rule r on t", "0007_sample")).toThrow(/drops a rule/);
  });
});
