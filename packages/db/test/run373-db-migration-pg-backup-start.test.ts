import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-backup-start", () => {
  test("db-migration-pg-backup-start", () => {
    expect(() => assertMigrationTextAllowed("select pg_backup_start('x')", "0007_sample")).toThrow(/calls pg_backup_start/);
    expect(() => assertMigrationTextAllowed("select pg_backup_start /* comment */ ('x')", "0007_sample")).toThrow(/calls pg_backup_start/);
    expect(() => assertMigrationTextAllowed("select \"pg_backup_start\"('x')", "0007_sample")).toThrow(/calls pg_backup_start/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_backup_start('x'); END $$", "0007_sample")).toThrow(/calls pg_backup_start/);
    expect(() => assertMigrationTextAllowed("DO 'BEGIN PERFORM pg_backup_start('x'); END'", "0007_sample")).toThrow(/calls pg_backup_start/);
    expect(() => assertMigrationTextAllowed("-- select pg_backup_start('x')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_backup_start('x')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
