import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-publication", () => {
  test("db-migration-drop-publication", () => {
    expect(() => assertMigrationTextAllowed("drop publication pub", "0007_sample")).toThrow(/drops a publication/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("drop /* reviewed */ publication pub", "0007_sample")).toThrow(/drops a publication/);
    expect(() => assertMigrationTextAllowed("drop -- reviewed\npublication pub", "0007_sample")).toThrow(/drops a publication/);
    expect(() => assertMigrationTextAllowed("-- drop publication\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('drop publication')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("do $$ begin raise notice 'drop publication'; end $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("drop aggregate agg(int)", "0007_sample")).toThrow(/drops an aggregate/);
    expect(() => assertMigrationTextAllowed("drop rule r on t", "0007_sample")).toThrow(/drops a rule/);
  });
});
