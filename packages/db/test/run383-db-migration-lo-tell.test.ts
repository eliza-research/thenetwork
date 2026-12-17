import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-lo-tell", () => {
  test("db-migration-lo-tell", () => {
    expect(() => assertMigrationTextAllowed("select lo_tell(0)", "0007_sample")).toThrow(/calls lo_tell/);
    expect(() => assertMigrationTextAllowed("select lo_tell /* comment */ (0)", "0007_sample")).toThrow(/calls lo_tell/);
    expect(() => assertMigrationTextAllowed("select \"lo_tell\"(0)", "0007_sample")).toThrow(/calls lo_tell/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM lo_tell(0); END $$", "0007_sample")).toThrow(/calls lo_tell/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM lo_tell(''x''); END'", "0007_sample")).toThrow(/calls lo_tell/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select lo_tell(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_tell/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select lo_' || 'tell(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_tell/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select lo_tell(''x'')'); END $$", "0007_sample")).toThrow(/calls lo_tell/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform lo_tell(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls lo_tell/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(108) || 'o_tell(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_tell/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(108)||chr(111)||chr(95)||chr(116)||chr(101)||chr(108)||chr(108)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls lo_tell/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(108) || 'o_tell(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select lo_tell(0)\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select lo_tell(0)')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ($$select lo_tell('x')$$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select lo_tell(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_tell/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select lo\\x5ftell(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_tell/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE x text := 'select lo_tell(''x'')'; BEGIN EXECUTE x; END $$", "0007_sample")).toThrow(/calls lo_tell/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %s(''x'')', 'lo_tell'); END $$", "0007_sample")).toThrow(/calls lo_tell/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE x text := 'select lo_tell(''x'')'; BEGIN RAISE NOTICE 'y'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE ('select lo_tell(''x'')'); END $$", "0007_sample")).toThrow(/calls lo_tell/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE concat('select lo_', 'tell(''x'')'); END $$", "0007_sample")).toThrow(/calls lo_tell/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE lower('SELECT LO_TELL(''x'')'); END $$", "0007_sample")).toThrow(/calls lo_tell/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(108::int) || 'o_tell(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_tell/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(107+1) || 'o_tell(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_tell/);
    expect(() => assertMigrationTextAllowed("select U&\"\\006Co_tell\"('x')", "0007_sample")).toThrow(/calls lo_tell/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select lo_%s(''x'')', 'tell'); END $$", "0007_sample")).toThrow(/calls lo_tell/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE x text := 'lo_tell'; BEGIN EXECUTE 'select ' || x || '(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_tell/);
    expect(() => assertMigrationTextAllowed("insert into t values (concat('lo_tell', '(''x'')'))", "0007_sample")).not.toThrow();
  });
});
