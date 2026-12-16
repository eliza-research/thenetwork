import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-aggregate", () => {
  test("db-migration-drop-aggregate", () => {
    expect(() => assertMigrationTextAllowed("drop aggregate agg(int)", "0007_sample")).toThrow(/drops an aggregate/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("drop /* comment */ aggregate agg(int)", "0007_sample")).toThrow(/drops an aggregate/);
    expect(() => assertMigrationTextAllowed("-- drop aggregate\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("/* drop aggregate */ create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('drop aggregate')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("do $$ begin raise notice 'drop aggregate'; end $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("drop rule x", "0007_sample")).toThrow(/drops a rule/);
    expect(() => assertMigrationTextAllowed("drop collation x", "0007_sample")).toThrow(/drops a collation/);
    expect(() => assertMigrationTextAllowed("drop /* reviewed */ event trigger et", "0007_sample")).toThrow(/drops an event trigger/);
    expect(() => assertMigrationTextAllowed("drop foreign table ft", "0007_sample")).toThrow(/drops a foreign table/);
    expect(() => assertMigrationTextAllowed("drop language plpgsql", "0007_sample")).toThrow(/drops a procedural language/);
  });
});
