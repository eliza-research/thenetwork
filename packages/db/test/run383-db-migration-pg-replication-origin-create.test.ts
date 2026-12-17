import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-replication-origin-create", () => {
  test("db-migration-pg-replication-origin-create", () => {
    expect(() => assertMigrationTextAllowed("select pg_replication_origin_create('o')", "0007_sample")).toThrow(/calls pg_replication_origin_create/);
    expect(() => assertMigrationTextAllowed("select pg_replication_origin_create /* comment */ ('o')", "0007_sample")).toThrow(/calls pg_replication_origin_create/);
    expect(() => assertMigrationTextAllowed("select \"pg_replication_origin_create\"('o')", "0007_sample")).toThrow(/calls pg_replication_origin_create/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_replication_origin_create('o'); END $$", "0007_sample")).toThrow(/calls pg_replication_origin_create/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_replication_origin_create(''x''); END'", "0007_sample")).toThrow(/calls pg_replication_origin_create/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_replication_origin_create(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_replication_origin_create/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_replication_origin_' || 'create(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_replication_origin_create/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_replication_origin_create(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_replication_origin_create/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_replication_origin_create(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_replication_origin_create/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_replication_origin_create(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_replication_origin_create/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(112)||chr(103)||chr(95)||chr(114)||chr(101)||chr(112)||chr(108)||chr(105)||chr(99)||chr(97)||chr(116)||chr(105)||chr(111)||chr(110)||chr(95)||chr(111)||chr(114)||chr(105)||chr(103)||chr(105)||chr(110)||chr(95)||chr(99)||chr(114)||chr(101)||chr(97)||chr(116)||chr(101)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls pg_replication_origin_create/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_replication_origin_create(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select pg_replication_origin_create('o')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_replication_origin_create('o')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ($$select pg_replication_origin_create('x')$$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select pg_replication_origin_create(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_replication_origin_create/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select pg\\x5freplication_origin_create(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_replication_origin_create/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE x text := 'select pg_replication_origin_create(''x'')'; BEGIN EXECUTE x; END $$", "0007_sample")).toThrow(/calls pg_replication_origin_create/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %s(''x'')', 'pg_replication_origin_create'); END $$", "0007_sample")).toThrow(/calls pg_replication_origin_create/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE x text := 'select pg_replication_origin_create(''x'')'; BEGIN RAISE NOTICE 'y'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE ('select pg_replication_origin_create(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_replication_origin_create/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE concat('select pg_', 'replication_origin_create(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_replication_origin_create/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE lower('SELECT PG_REPLICATION_ORIGIN_CREATE(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_replication_origin_create/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112::int) || 'g_replication_origin_create(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_replication_origin_create/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(111+1) || 'g_replication_origin_create(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_replication_origin_create/);
    expect(() => assertMigrationTextAllowed("select U&\"\\0070g_replication_origin_create\"('x')", "0007_sample")).toThrow(/calls pg_replication_origin_create/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_%s(''x'')', 'replication_origin_create'); END $$", "0007_sample")).toThrow(/calls pg_replication_origin_create/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE x text := 'pg_replication_origin_create'; BEGIN EXECUTE 'select ' || x || '(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_replication_origin_create/);
    expect(() => assertMigrationTextAllowed("insert into t values (concat('pg_replication_origin_create', '(''x'')'))", "0007_sample")).not.toThrow();
  });
});
