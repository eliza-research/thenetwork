import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-dblink-is-busy", () => {
  test("db-migration-dblink-is-busy", () => {
    expect(() => assertMigrationTextAllowed("select dblink_is_busy('c')", "0007_sample")).toThrow(/calls dblink_is_busy/);
    expect(() => assertMigrationTextAllowed("select dblink_is_busy /* comment */ ('c')", "0007_sample")).toThrow(/calls dblink_is_busy/);
    expect(() => assertMigrationTextAllowed("select \"dblink_is_busy\"('c')", "0007_sample")).toThrow(/calls dblink_is_busy/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM dblink_is_busy('c'); END $$", "0007_sample")).toThrow(/calls dblink_is_busy/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM dblink_is_busy(''x''); END'", "0007_sample")).toThrow(/calls dblink_is_busy/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select dblink_is_busy(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_is_busy/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select dblink_is_' || 'busy(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_is_busy/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select dblink_is_busy(''x'')'); END $$", "0007_sample")).toThrow(/calls dblink_is_busy/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform dblink_is_busy(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls dblink_is_busy/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(100) || 'blink_is_busy(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_is_busy/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(100)||chr(98)||chr(108)||chr(105)||chr(110)||chr(107)||chr(95)||chr(105)||chr(115)||chr(95)||chr(98)||chr(117)||chr(115)||chr(121)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls dblink_is_busy/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(100) || 'blink_is_busy(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select dblink_is_busy('c')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select dblink_is_busy('c')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
