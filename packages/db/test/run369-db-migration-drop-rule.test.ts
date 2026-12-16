import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-rule", () => {
  test("db-migration-drop-rule", () => {
    expect(() => assertMigrationTextAllowed("drop rule r on t", "0007_sample")).toThrow(/drops a rule/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("drop /* comment */ rule r on t", "0007_sample")).toThrow(/drops a rule/);
    expect(() => assertMigrationTextAllowed("-- drop rule\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("/* drop rule */ create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('drop rule')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("do $$ begin raise notice 'drop rule'; end $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("drop aggregate x", "0007_sample")).toThrow(/drops an aggregate/);
    expect(() => assertMigrationTextAllowed("drop collation x", "0007_sample")).toThrow(/drops a collation/);
    expect(() => assertMigrationTextAllowed("drop /* reviewed */ event trigger et", "0007_sample")).toThrow(/drops an event trigger/);
    expect(() => assertMigrationTextAllowed("drop foreign table ft", "0007_sample")).toThrow(/drops a foreign table/);
    expect(() => assertMigrationTextAllowed("drop language plpgsql", "0007_sample")).toThrow(/drops a procedural language/);
  });
});
