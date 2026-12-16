import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-stat-reset-replication-slot", () => {
  test("db-migration-pg-stat-reset-replication-slot", () => {
    expect(() => assertMigrationTextAllowed("select pg_stat_reset_replication_slot('s')", "0007_sample")).toThrow(/calls pg_stat_reset_replication_slot/);
    expect(() => assertMigrationTextAllowed("select pg_stat_reset_replication_slot /* comment */ ('s')", "0007_sample")).toThrow(/calls pg_stat_reset_replication_slot/);
    expect(() => assertMigrationTextAllowed("select \"pg_stat_reset_replication_slot\"('s')", "0007_sample")).toThrow(/calls pg_stat_reset_replication_slot/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_stat_reset_replication_slot('s'); END $$", "0007_sample")).toThrow(/calls pg_stat_reset_replication_slot/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_stat_reset_replication_slot(''x''); END'", "0007_sample")).toThrow(/calls pg_stat_reset_replication_slot/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_stat_reset_replication_slot(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_stat_reset_replication_slot/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_stat_reset_replication_' || 'slot(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_stat_reset_replication_slot/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_stat_reset_replication_slot(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_stat_reset_replication_slot/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_stat_reset_replication_slot(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_stat_reset_replication_slot/);
    expect(() => assertMigrationTextAllowed("-- select pg_stat_reset_replication_slot('s')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_stat_reset_replication_slot('s')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_stat_reset_replication_slot(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_stat_reset_replication_slot/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_stat_reset_replication_slot(''x'')')", "0007_sample")).not.toThrow();
  });
});
