import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-collation", () => {
  test("db-migration-drop-collation", () => {
    expect(() => assertMigrationTextAllowed("drop collation en_us", "0007_sample")).toThrow(/drops a collation/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("drop /* comment */ collation en_us", "0007_sample")).toThrow(/drops a collation/);
    expect(() => assertMigrationTextAllowed("-- drop collation\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("/* drop collation */ create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('drop collation')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("do $$ begin raise notice 'drop collation'; end $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("drop aggregate x", "0007_sample")).toThrow(/drops an aggregate/);
    expect(() => assertMigrationTextAllowed("drop rule x", "0007_sample")).toThrow(/drops a rule/);
    expect(() => assertMigrationTextAllowed("drop /* reviewed */ event trigger et", "0007_sample")).toThrow(/drops an event trigger/);
    expect(() => assertMigrationTextAllowed("drop foreign table ft", "0007_sample")).toThrow(/drops a foreign table/);
    expect(() => assertMigrationTextAllowed("drop language plpgsql", "0007_sample")).toThrow(/drops a procedural language/);
  });
});
