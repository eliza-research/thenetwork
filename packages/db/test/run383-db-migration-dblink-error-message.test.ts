import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-dblink-error-message", () => {
  test("db-migration-dblink-error-message", () => {
    expect(() => assertMigrationTextAllowed("select dblink_error_message('c')", "0007_sample")).toThrow(/calls dblink_error_message/);
    expect(() => assertMigrationTextAllowed("select dblink_error_message /* comment */ ('c')", "0007_sample")).toThrow(/calls dblink_error_message/);
    expect(() => assertMigrationTextAllowed("select \"dblink_error_message\"('c')", "0007_sample")).toThrow(/calls dblink_error_message/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM dblink_error_message('c'); END $$", "0007_sample")).toThrow(/calls dblink_error_message/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM dblink_error_message(''x''); END'", "0007_sample")).toThrow(/calls dblink_error_message/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select dblink_error_message(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_error_message/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select dblink_error_' || 'message(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_error_message/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select dblink_error_message(''x'')'); END $$", "0007_sample")).toThrow(/calls dblink_error_message/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform dblink_error_message(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls dblink_error_message/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(100) || 'blink_error_message(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_error_message/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(100)||chr(98)||chr(108)||chr(105)||chr(110)||chr(107)||chr(95)||chr(101)||chr(114)||chr(114)||chr(111)||chr(114)||chr(95)||chr(109)||chr(101)||chr(115)||chr(115)||chr(97)||chr(103)||chr(101)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls dblink_error_message/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(100) || 'blink_error_message(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select dblink_error_message('c')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select dblink_error_message('c')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ($$select dblink_error_message('x')$$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select dblink_error_message(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_error_message/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select dblink\\x5ferror_message(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_error_message/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE x text := 'select dblink_error_message(''x'')'; BEGIN EXECUTE x; END $$", "0007_sample")).toThrow(/calls dblink_error_message/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %s(''x'')', 'dblink_error_message'); END $$", "0007_sample")).toThrow(/calls dblink_error_message/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE x text := 'select dblink_error_message(''x'')'; BEGIN RAISE NOTICE 'y'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE ('select dblink_error_message(''x'')'); END $$", "0007_sample")).toThrow(/calls dblink_error_message/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE concat('select dblink_', 'error_message(''x'')'); END $$", "0007_sample")).toThrow(/calls dblink_error_message/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE lower('SELECT DBLINK_ERROR_MESSAGE(''x'')'); END $$", "0007_sample")).toThrow(/calls dblink_error_message/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(100::int) || 'blink_error_message(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_error_message/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(99+1) || 'blink_error_message(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_error_message/);
    expect(() => assertMigrationTextAllowed("select U&\"\\0064blink_error_message\"('x')", "0007_sample")).toThrow(/calls dblink_error_message/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select dblink_%s(''x'')', 'error_message'); END $$", "0007_sample")).toThrow(/calls dblink_error_message/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE x text := 'dblink_error_message'; BEGIN EXECUTE 'select ' || x || '(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_error_message/);
    expect(() => assertMigrationTextAllowed("insert into t values (concat('dblink_error_message', '(''x'')'))", "0007_sample")).not.toThrow();
  });
});
