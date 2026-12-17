import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-dblink-close", () => {
  test("db-migration-dblink-close", () => {
    expect(() => assertMigrationTextAllowed("select dblink_close('conn')", "0007_sample")).toThrow(/calls dblink_close/);
    expect(() => assertMigrationTextAllowed("select dblink_close /* comment */ ('conn')", "0007_sample")).toThrow(/calls dblink_close/);
    expect(() => assertMigrationTextAllowed("select \"dblink_close\"('conn')", "0007_sample")).toThrow(/calls dblink_close/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM dblink_close('conn'); END $$", "0007_sample")).toThrow(/calls dblink_close/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM dblink_close(''x''); END'", "0007_sample")).toThrow(/calls dblink_close/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select dblink_close(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_close/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select dblink_' || 'close(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_close/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select dblink_close(''x'')'); END $$", "0007_sample")).toThrow(/calls dblink_close/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform dblink_close(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls dblink_close/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(100) || 'blink_close(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_close/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(100)||chr(98)||chr(108)||chr(105)||chr(110)||chr(107)||chr(95)||chr(99)||chr(108)||chr(111)||chr(115)||chr(101)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls dblink_close/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select dblink_ close ('conn')'; END $$", "0007_sample")).toThrow(/calls dblink_close/);
    expect(() => assertMigrationTextAllowed("select dblink_close_extra('conn')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select dblink_close_extra('conn')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(100) || 'blink_close(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select dblink_close('conn')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select dblink_close('conn')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %s()', 'dblink_close'); END $$", "0007_sample")).toThrow(/calls dblink_close/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %I()', 'dblink_close'); END $$", "0007_sample")).toThrow(/calls dblink_close/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %s(''x'')', 'dblink_close'); END $$", "0007_sample")).toThrow(/calls dblink_close/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select dblink_close()'; END $$", "0007_sample")).toThrow(/calls dblink_close/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select dblink_close\\x28\\x29'; END $$", "0007_sample")).toThrow(/calls dblink_close/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE ('select dblink_close()'); END $$", "0007_sample")).toThrow(/calls dblink_close/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as E'begin perform dblink_close(); end' language plpgsql", "0007_sample")).toThrow(/calls dblink_close/);
    expect(() => assertMigrationTextAllowed("insert into t values ($$select dblink_close()$$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ($note$Example: dblink_close()$note$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select my_dblink_close()'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (format('select %s()', 'dblink_close'))", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('insert into t values (%L)', 'dblink_close()'); END $$", "0007_sample")).not.toThrow();
  });
});
