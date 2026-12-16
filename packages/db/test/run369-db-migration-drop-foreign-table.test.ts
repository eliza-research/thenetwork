import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-foreign-table", () => {
  test("db-migration-drop-foreign-table", () => {
    expect(() => assertMigrationTextAllowed("drop foreign table ft", "0007_sample")).toThrow(/drops a foreign table/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("drop /* reviewed */ foreign table ft", "0007_sample")).toThrow(/drops a foreign table/);
    expect(() => assertMigrationTextAllowed("drop -- reviewed\nforeign table ft", "0007_sample")).toThrow(/drops a foreign table/);
    expect(() => assertMigrationTextAllowed("-- drop foreign table\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('drop foreign table')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("do $$ begin raise notice 'drop foreign table'; end $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("drop aggregate agg(int)", "0007_sample")).toThrow(/drops an aggregate/);
    expect(() => assertMigrationTextAllowed("drop rule r on t", "0007_sample")).toThrow(/drops a rule/);
  });
});
