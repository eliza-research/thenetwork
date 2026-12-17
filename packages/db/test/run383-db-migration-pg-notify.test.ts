import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-notify", () => {
  test("db-migration-pg-notify", () => {
    expect(() => assertMigrationTextAllowed("select pg_notify('chan', 'x')", "0007_sample")).toThrow(/calls pg_notify/);
    expect(() => assertMigrationTextAllowed("select pg_notify /* comment */ ('chan', 'x')", "0007_sample")).toThrow(/calls pg_notify/);
    expect(() => assertMigrationTextAllowed("select \"pg_notify\"('chan', 'x')", "0007_sample")).toThrow(/calls pg_notify/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_notify('chan', 'x'); END $$", "0007_sample")).toThrow(/calls pg_notify/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_notify(''x''); END'", "0007_sample")).toThrow(/calls pg_notify/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_notify(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_notify/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_' || 'notify(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_notify/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_notify(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_notify/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_notify(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_notify/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_notify(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_notify/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(112)||chr(103)||chr(95)||chr(110)||chr(111)||chr(116)||chr(105)||chr(102)||chr(121)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls pg_notify/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_notify(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select pg_notify('chan', 'x')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_notify('chan', 'x')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ($$select pg_notify('x')$$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select pg_notify(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_notify/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select pg\\x5fnotify(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_notify/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE x text := 'select pg_notify(''x'')'; BEGIN EXECUTE x; END $$", "0007_sample")).toThrow(/calls pg_notify/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %s(''x'')', 'pg_notify'); END $$", "0007_sample")).toThrow(/calls pg_notify/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE x text := 'select pg_notify(''x'')'; BEGIN RAISE NOTICE 'y'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE ('select pg_notify(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_notify/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE concat('select pg_', 'notify(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_notify/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE lower('SELECT PG_NOTIFY(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_notify/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112::int) || 'g_notify(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_notify/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(111+1) || 'g_notify(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_notify/);
    expect(() => assertMigrationTextAllowed("select U&\"\\0070g_notify\"('x')", "0007_sample")).toThrow(/calls pg_notify/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_%s(''x'')', 'notify'); END $$", "0007_sample")).toThrow(/calls pg_notify/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE x text := 'pg_notify'; BEGIN EXECUTE 'select ' || x || '(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_notify/);
    expect(() => assertMigrationTextAllowed("insert into t values (concat('pg_notify', '(''x'')'))", "0007_sample")).not.toThrow();
  });
});
