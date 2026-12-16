import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-backup-stop", () => {
  test("db-migration-pg-backup-stop", () => {
    expect(() => assertMigrationTextAllowed("select pg_backup_stop()", "0007_sample")).toThrow(/calls pg_backup_stop/);
    expect(() => assertMigrationTextAllowed("select pg_backup_stop /* comment */ ()", "0007_sample")).toThrow(/calls pg_backup_stop/);
    expect(() => assertMigrationTextAllowed("select \"pg_backup_stop\"()", "0007_sample")).toThrow(/calls pg_backup_stop/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_backup_stop(); END $$", "0007_sample")).toThrow(/calls pg_backup_stop/);
    expect(() => assertMigrationTextAllowed("DO 'BEGIN PERFORM pg_backup_stop(); END'", "0007_sample")).toThrow(/calls pg_backup_stop/);
    expect(() => assertMigrationTextAllowed("-- select pg_backup_stop()\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_backup_stop()')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
