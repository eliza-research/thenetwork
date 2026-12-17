import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-logical-emit-message", () => {
  test("db-migration-pg-logical-emit-message", () => {
    expect(() => assertMigrationTextAllowed("select pg_logical_emit_message(true, 'p', 'x')", "0007_sample")).toThrow(/calls pg_logical_emit_message/);
    expect(() => assertMigrationTextAllowed("select pg_logical_emit_message /* comment */ (true, 'p', 'x')", "0007_sample")).toThrow(/calls pg_logical_emit_message/);
    expect(() => assertMigrationTextAllowed("select \"pg_logical_emit_message\"(true, 'p', 'x')", "0007_sample")).toThrow(/calls pg_logical_emit_message/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_logical_emit_message(true, 'p', 'x'); END $$", "0007_sample")).toThrow(/calls pg_logical_emit_message/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_logical_emit_message(''x''); END'", "0007_sample")).toThrow(/calls pg_logical_emit_message/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_logical_emit_message(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_logical_emit_message/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_logical_emit_' || 'message(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_logical_emit_message/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_logical_emit_message(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_logical_emit_message/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_logical_emit_message(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_logical_emit_message/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_logical_emit_message(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_logical_emit_message/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(112)||chr(103)||chr(95)||chr(108)||chr(111)||chr(103)||chr(105)||chr(99)||chr(97)||chr(108)||chr(95)||chr(101)||chr(109)||chr(105)||chr(116)||chr(95)||chr(109)||chr(101)||chr(115)||chr(115)||chr(97)||chr(103)||chr(101)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls pg_logical_emit_message/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_logical_emit_message(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select pg_logical_emit_message(true, 'p', 'x')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_logical_emit_message(true, 'p', 'x')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ($$select pg_logical_emit_message('x')$$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select pg_logical_emit_message(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_logical_emit_message/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select pg\\x5flogical_emit_message(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_logical_emit_message/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE x text := 'select pg_logical_emit_message(''x'')'; BEGIN EXECUTE x; END $$", "0007_sample")).toThrow(/calls pg_logical_emit_message/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %s(''x'')', 'pg_logical_emit_message'); END $$", "0007_sample")).toThrow(/calls pg_logical_emit_message/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE x text := 'select pg_logical_emit_message(''x'')'; BEGIN RAISE NOTICE 'y'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE ('select pg_logical_emit_message(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_logical_emit_message/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE concat('select pg_', 'logical_emit_message(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_logical_emit_message/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE lower('SELECT PG_LOGICAL_EMIT_MESSAGE(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_logical_emit_message/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112::int) || 'g_logical_emit_message(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_logical_emit_message/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(111+1) || 'g_logical_emit_message(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_logical_emit_message/);
    expect(() => assertMigrationTextAllowed("select U&\"\\0070g_logical_emit_message\"('x')", "0007_sample")).toThrow(/calls pg_logical_emit_message/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_%s(''x'')', 'logical_emit_message'); END $$", "0007_sample")).toThrow(/calls pg_logical_emit_message/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE x text := 'pg_logical_emit_message'; BEGIN EXECUTE 'select ' || x || '(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_logical_emit_message/);
    expect(() => assertMigrationTextAllowed("insert into t values (concat('pg_logical_emit_message', '(''x'')'))", "0007_sample")).not.toThrow();
  });
});
