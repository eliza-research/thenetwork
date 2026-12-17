import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-buffercache-evict", () => {
  test("db-migration-pg-buffercache-evict", () => {
    expect(() => assertMigrationTextAllowed("select pg_buffercache_evict('t')", "0007_sample")).toThrow(/calls pg_buffercache_evict/);
    expect(() => assertMigrationTextAllowed("select pg_buffercache_evict /* comment */ ('t')", "0007_sample")).toThrow(/calls pg_buffercache_evict/);
    expect(() => assertMigrationTextAllowed("select \"pg_buffercache_evict\"('t')", "0007_sample")).toThrow(/calls pg_buffercache_evict/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_buffercache_evict('t'); END $$", "0007_sample")).toThrow(/calls pg_buffercache_evict/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_buffercache_evict(''x''); END'", "0007_sample")).toThrow(/calls pg_buffercache_evict/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_buffercache_evict(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_buffercache_evict/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_buffercache_' || 'evict(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_buffercache_evict/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_buffercache_evict(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_buffercache_evict/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_buffercache_evict(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_buffercache_evict/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_buffercache_evict(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_buffercache_evict/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(112)||chr(103)||chr(95)||chr(98)||chr(117)||chr(102)||chr(102)||chr(101)||chr(114)||chr(99)||chr(97)||chr(99)||chr(104)||chr(101)||chr(95)||chr(101)||chr(118)||chr(105)||chr(99)||chr(116)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls pg_buffercache_evict/);
    expect(() => assertMigrationTextAllowed("select pg_buffercache_evict_extra('t')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_buffercache_evict_extra('t')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_buffercache_evict(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select pg_buffercache_evict('t')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_buffercache_evict('t')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_buffercache_ evict(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_buffercache_evict/);
  });
});
