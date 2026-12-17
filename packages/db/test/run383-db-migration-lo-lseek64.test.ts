import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-lo-lseek64", () => {
  test("db-migration-lo-lseek64", () => {
    expect(() => assertMigrationTextAllowed("select lo_lseek64(0, 0, 0)", "0007_sample")).toThrow(/calls lo_lseek64/);
    expect(() => assertMigrationTextAllowed("select lo_lseek64 /* comment */ (0, 0, 0)", "0007_sample")).toThrow(/calls lo_lseek64/);
    expect(() => assertMigrationTextAllowed("select \"lo_lseek64\"(0, 0, 0)", "0007_sample")).toThrow(/calls lo_lseek64/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM lo_lseek64(0, 0, 0); END $$", "0007_sample")).toThrow(/calls lo_lseek64/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM lo_lseek64(''x''); END'", "0007_sample")).toThrow(/calls lo_lseek64/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select lo_lseek64(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_lseek64/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select lo_' || 'lseek64(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_lseek64/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select lo_lseek64(''x'')'); END $$", "0007_sample")).toThrow(/calls lo_lseek64/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform lo_lseek64(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls lo_lseek64/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(108) || 'o_lseek64(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_lseek64/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(108)||chr(111)||chr(95)||chr(108)||chr(115)||chr(101)||chr(101)||chr(107)||chr(54)||chr(52)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls lo_lseek64/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(108) || 'o_lseek64(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select lo_lseek64(0, 0, 0)\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select lo_lseek64(0, 0, 0)')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ($$select lo_lseek64('x')$$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select lo_lseek64(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_lseek64/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select lo\\x5flseek64(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_lseek64/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE x text := 'select lo_lseek64(''x'')'; BEGIN EXECUTE x; END $$", "0007_sample")).toThrow(/calls lo_lseek64/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %s(''x'')', 'lo_lseek64'); END $$", "0007_sample")).toThrow(/calls lo_lseek64/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE x text := 'select lo_lseek64(''x'')'; BEGIN RAISE NOTICE 'y'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE ('select lo_lseek64(''x'')'); END $$", "0007_sample")).toThrow(/calls lo_lseek64/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE concat('select lo_', 'lseek64(''x'')'); END $$", "0007_sample")).toThrow(/calls lo_lseek64/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE lower('SELECT LO_LSEEK64(''x'')'); END $$", "0007_sample")).toThrow(/calls lo_lseek64/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(108::int) || 'o_lseek64(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_lseek64/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(107+1) || 'o_lseek64(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_lseek64/);
    expect(() => assertMigrationTextAllowed("select U&\"\\006Co_lseek64\"('x')", "0007_sample")).toThrow(/calls lo_lseek64/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select lo_%s(''x'')', 'lseek64'); END $$", "0007_sample")).toThrow(/calls lo_lseek64/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE x text := 'lo_lseek64'; BEGIN EXECUTE 'select ' || x || '(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_lseek64/);
    expect(() => assertMigrationTextAllowed("insert into t values (concat('lo_lseek64', '(''x'')'))", "0007_sample")).not.toThrow();
  });
});
