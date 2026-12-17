import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-dblink-build-sql-insert", () => {
  test("db-migration-dblink-build-sql-insert", () => {
    expect(() => assertMigrationTextAllowed("select dblink_build_sql_insert('t', '1', 1, array['x'])", "0007_sample")).toThrow(/calls dblink_build_sql_insert/);
    expect(() => assertMigrationTextAllowed("select dblink_build_sql_insert /* comment */ ('t', '1', 1, array['x'])", "0007_sample")).toThrow(/calls dblink_build_sql_insert/);
    expect(() => assertMigrationTextAllowed("select \"dblink_build_sql_insert\"('t', '1', 1, array['x'])", "0007_sample")).toThrow(/calls dblink_build_sql_insert/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM dblink_build_sql_insert('t', '1', 1, array['x']); END $$", "0007_sample")).toThrow(/calls dblink_build_sql_insert/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM dblink_build_sql_insert(''x''); END'", "0007_sample")).toThrow(/calls dblink_build_sql_insert/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select dblink_build_sql_insert(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_build_sql_insert/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select dblink_build_sql_' || 'insert(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_build_sql_insert/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select dblink_build_sql_insert(''x'')'); END $$", "0007_sample")).toThrow(/calls dblink_build_sql_insert/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform dblink_build_sql_insert(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls dblink_build_sql_insert/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(100) || 'blink_build_sql_insert(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_build_sql_insert/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(100)||chr(98)||chr(108)||chr(105)||chr(110)||chr(107)||chr(95)||chr(98)||chr(117)||chr(105)||chr(108)||chr(100)||chr(95)||chr(115)||chr(113)||chr(108)||chr(95)||chr(105)||chr(110)||chr(115)||chr(101)||chr(114)||chr(116)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls dblink_build_sql_insert/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(100) || 'blink_build_sql_insert(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select dblink_build_sql_insert('t', '1', 1, array['x'])\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select dblink_build_sql_insert('t', '1', 1, array['x'])')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
