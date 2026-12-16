import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-cast", () => {
  test("db-migration-drop-cast", () => {
    expect(() => assertMigrationTextAllowed("drop cast (int as text)", "0007_sample")).toThrow(/drops a cast/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("drop /* reviewed */ cast (int as text)", "0007_sample")).toThrow(/drops a cast/);
    expect(() => assertMigrationTextAllowed("drop -- reviewed\ncast (int as text)", "0007_sample")).toThrow(/drops a cast/);
    expect(() => assertMigrationTextAllowed("-- drop cast\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('drop cast')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("do $$ begin raise notice 'drop cast'; end $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("drop aggregate agg(int)", "0007_sample")).toThrow(/drops an aggregate/);
    expect(() => assertMigrationTextAllowed("drop rule r on t", "0007_sample")).toThrow(/drops a rule/);
  });
});
