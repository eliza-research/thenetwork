import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-rotate-logfile", () => {
  test("db-migration-pg-rotate-logfile", () => {
    expect(() => assertMigrationTextAllowed("select pg_rotate_logfile()", "0007_sample")).toThrow(/calls pg_rotate_logfile/);
    expect(() => assertMigrationTextAllowed("select pg_rotate_logfile /* comment */ ()", "0007_sample")).toThrow(/calls pg_rotate_logfile/);
    expect(() => assertMigrationTextAllowed("-- select pg_rotate_logfile()\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_rotate_logfile()')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("select \"pg_rotate_logfile\"()", "0007_sample")).toThrow(/calls pg_rotate_logfile/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_rotate_logfile(); END $$", "0007_sample")).toThrow(/calls pg_rotate_logfile/);
    expect(() => assertMigrationTextAllowed("DO 'BEGIN PERFORM pg_rotate_logfile(); END'", "0007_sample")).toThrow(/calls pg_rotate_logfile/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
  });
});
