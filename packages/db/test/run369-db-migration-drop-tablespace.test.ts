import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-tablespace", () => {
  test("db-migration-drop-tablespace", () => {
    expect(() => assertMigrationTextAllowed("drop tablespace ts", "0007_sample")).toThrow(/drops a tablespace/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("drop /* reviewed */ tablespace ts", "0007_sample")).toThrow(/drops a tablespace/);
    expect(() => assertMigrationTextAllowed("drop -- reviewed\ntablespace ts", "0007_sample")).toThrow(/drops a tablespace/);
    expect(() => assertMigrationTextAllowed("-- drop tablespace\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('drop tablespace')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("do $$ begin raise notice 'drop tablespace'; end $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("drop aggregate agg(int)", "0007_sample")).toThrow(/drops an aggregate/);
    expect(() => assertMigrationTextAllowed("drop rule r on t", "0007_sample")).toThrow(/drops a rule/);
  });
});
