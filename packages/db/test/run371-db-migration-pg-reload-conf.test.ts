import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-reload-conf", () => {
  test("db-migration-pg-reload-conf", () => {
    expect(() => assertMigrationTextAllowed("select pg_reload_conf()", "0007_sample")).toThrow(/calls pg_reload_conf/);
    expect(() => assertMigrationTextAllowed("select pg_reload_conf /* comment */ ()", "0007_sample")).toThrow(/calls pg_reload_conf/);
    expect(() => assertMigrationTextAllowed("-- select pg_reload_conf()\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_reload_conf()')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("select \"pg_reload_conf\"()", "0007_sample")).toThrow(/calls pg_reload_conf/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_reload_conf(); END $$", "0007_sample")).toThrow(/calls pg_reload_conf/);
    expect(() => assertMigrationTextAllowed("DO 'BEGIN PERFORM pg_reload_conf(); END'", "0007_sample")).toThrow(/calls pg_reload_conf/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
  });
});
