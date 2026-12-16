import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-language", () => {
  test("db-migration-drop-language", () => {
    expect(() => assertMigrationTextAllowed("drop language plpgsql", "0007_sample")).toThrow(/drops a procedural language/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("drop /* reviewed */ language plpgsql", "0007_sample")).toThrow(/drops a procedural language/);
    expect(() => assertMigrationTextAllowed("drop -- reviewed\nlanguage plpgsql", "0007_sample")).toThrow(/drops a procedural language/);
    expect(() => assertMigrationTextAllowed("-- drop language\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('drop language')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("do $$ begin raise notice 'drop language'; end $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("drop aggregate agg(int)", "0007_sample")).toThrow(/drops an aggregate/);
    expect(() => assertMigrationTextAllowed("drop rule r on t", "0007_sample")).toThrow(/drops a rule/);
  });
});
