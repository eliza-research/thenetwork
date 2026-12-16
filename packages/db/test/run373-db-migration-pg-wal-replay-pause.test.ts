import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-wal-replay-pause", () => {
  test("db-migration-pg-wal-replay-pause", () => {
    expect(() => assertMigrationTextAllowed("select pg_wal_replay_pause()", "0007_sample")).toThrow(/calls pg_wal_replay_pause/);
    expect(() => assertMigrationTextAllowed("select pg_wal_replay_pause /* comment */ ()", "0007_sample")).toThrow(/calls pg_wal_replay_pause/);
    expect(() => assertMigrationTextAllowed("select \"pg_wal_replay_pause\"()", "0007_sample")).toThrow(/calls pg_wal_replay_pause/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_wal_replay_pause(); END $$", "0007_sample")).toThrow(/calls pg_wal_replay_pause/);
    expect(() => assertMigrationTextAllowed("DO 'BEGIN PERFORM pg_wal_replay_pause(); END'", "0007_sample")).toThrow(/calls pg_wal_replay_pause/);
    expect(() => assertMigrationTextAllowed("-- select pg_wal_replay_pause()\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_wal_replay_pause()')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_wal_replay_pause(''x''); END'", "0007_sample")).toThrow(/calls pg_wal_replay_pause/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_wal_replay_pause(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_wal_replay_pause/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_wal_replay_' || 'pause(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_wal_replay_pause/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_wal_replay_pause(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_wal_replay_pause/);
  });
});
