import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-lo-lseek", () => {
  test("db-migration-lo-lseek", () => {
    expect(() => assertMigrationTextAllowed("select lo_lseek(0, 0, 0)", "0007_sample")).toThrow(/calls lo_lseek/);
    expect(() => assertMigrationTextAllowed("select lo_lseek /* comment */ (0, 0, 0)", "0007_sample")).toThrow(/calls lo_lseek/);
    expect(() => assertMigrationTextAllowed("select \"lo_lseek\"(0, 0, 0)", "0007_sample")).toThrow(/calls lo_lseek/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM lo_lseek(0, 0, 0); END $$", "0007_sample")).toThrow(/calls lo_lseek/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM lo_lseek(''x''); END'", "0007_sample")).toThrow(/calls lo_lseek/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select lo_lseek(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_lseek/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select lo_' || 'lseek(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_lseek/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select lo_lseek(''x'')'); END $$", "0007_sample")).toThrow(/calls lo_lseek/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform lo_lseek(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls lo_lseek/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(108) || 'o_lseek(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_lseek/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(108)||chr(111)||chr(95)||chr(108)||chr(115)||chr(101)||chr(101)||chr(107)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls lo_lseek/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(108) || 'o_lseek(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select lo_lseek(0, 0, 0)\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select lo_lseek(0, 0, 0)')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ($$select lo_lseek('x')$$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select lo_lseek(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_lseek/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select lo\\x5flseek(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_lseek/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE x text := 'select lo_lseek(''x'')'; BEGIN EXECUTE x; END $$", "0007_sample")).toThrow(/calls lo_lseek/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %s(''x'')', 'lo_lseek'); END $$", "0007_sample")).toThrow(/calls lo_lseek/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE x text := 'select lo_lseek(''x'')'; BEGIN RAISE NOTICE 'y'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE ('select lo_lseek(''x'')'); END $$", "0007_sample")).toThrow(/calls lo_lseek/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE concat('select lo_', 'lseek(''x'')'); END $$", "0007_sample")).toThrow(/calls lo_lseek/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE lower('SELECT LO_LSEEK(''x'')'); END $$", "0007_sample")).toThrow(/calls lo_lseek/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(108::int) || 'o_lseek(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_lseek/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(107+1) || 'o_lseek(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_lseek/);
    expect(() => assertMigrationTextAllowed("select U&\"\\006Co_lseek\"('x')", "0007_sample")).toThrow(/calls lo_lseek/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select lo_%s(''x'')', 'lseek'); END $$", "0007_sample")).toThrow(/calls lo_lseek/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE x text := 'lo_lseek'; BEGIN EXECUTE 'select ' || x || '(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_lseek/);
    expect(() => assertMigrationTextAllowed("insert into t values (concat('lo_lseek', '(''x'')'))", "0007_sample")).not.toThrow();
  });
});
