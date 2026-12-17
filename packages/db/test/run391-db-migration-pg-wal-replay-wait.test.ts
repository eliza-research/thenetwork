import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-wal-replay-wait", () => {
  test("db-migration-pg-wal-replay-wait", () => {
    expect(() => assertMigrationTextAllowed("select pg_wal_replay_wait('0/3000000')", "0007_sample")).toThrow(/calls pg_wal_replay_wait/);
    expect(() => assertMigrationTextAllowed("select pg_wal_replay_wait /* comment */ ('0/3000000')", "0007_sample")).toThrow(/calls pg_wal_replay_wait/);
    expect(() => assertMigrationTextAllowed("select \"pg_wal_replay_wait\"('0/3000000')", "0007_sample")).toThrow(/calls pg_wal_replay_wait/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_wal_replay_wait('0/3000000'); END $$", "0007_sample")).toThrow(/calls pg_wal_replay_wait/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_wal_replay_wait(''x''); END'", "0007_sample")).toThrow(/calls pg_wal_replay_wait/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_wal_replay_wait(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_wal_replay_wait/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_wal_replay_' || 'wait(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_wal_replay_wait/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_wal_replay_wait(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_wal_replay_wait/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_wal_replay_wait(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_wal_replay_wait/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_wal_replay_wait(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_wal_replay_wait/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(112)||chr(103)||chr(95)||chr(119)||chr(97)||chr(108)||chr(95)||chr(114)||chr(101)||chr(112)||chr(108)||chr(97)||chr(121)||chr(95)||chr(119)||chr(97)||chr(105)||chr(116)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls pg_wal_replay_wait/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_wal_replay_ wait ('0/3000000')'; END $$", "0007_sample")).toThrow(/calls pg_wal_replay_wait/);
    expect(() => assertMigrationTextAllowed("select pg_wal_replay_wait_extra('0/3000000')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_wal_replay_wait_extra('0/3000000')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_wal_replay_wait(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select pg_wal_replay_wait('0/3000000')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_wal_replay_wait('0/3000000')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
