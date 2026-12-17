import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-dblink-get-pkey", () => {
  test("db-migration-dblink-get-pkey", () => {
    expect(() => assertMigrationTextAllowed("select dblink_get_pkey('t')", "0007_sample")).toThrow(/calls dblink_get_pkey/);
    expect(() => assertMigrationTextAllowed("select dblink_get_pkey /* comment */ ('t')", "0007_sample")).toThrow(/calls dblink_get_pkey/);
    expect(() => assertMigrationTextAllowed("select \"dblink_get_pkey\"('t')", "0007_sample")).toThrow(/calls dblink_get_pkey/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM dblink_get_pkey('t'); END $$", "0007_sample")).toThrow(/calls dblink_get_pkey/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM dblink_get_pkey(''x''); END'", "0007_sample")).toThrow(/calls dblink_get_pkey/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select dblink_get_pkey(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_get_pkey/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select dblink_get_' || 'pkey(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_get_pkey/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select dblink_get_pkey(''x'')'); END $$", "0007_sample")).toThrow(/calls dblink_get_pkey/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform dblink_get_pkey(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls dblink_get_pkey/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(100) || 'blink_get_pkey(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_get_pkey/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(100)||chr(98)||chr(108)||chr(105)||chr(110)||chr(107)||chr(95)||chr(103)||chr(101)||chr(116)||chr(95)||chr(112)||chr(107)||chr(101)||chr(121)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls dblink_get_pkey/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(100) || 'blink_get_pkey(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select dblink_get_pkey('t')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select dblink_get_pkey('t')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("select dblink_get_pkey_extra('c')", "0007_sample")).not.toThrow(); expect(() => assertMigrationTextAllowed("insert into t values ('select dblink_get_pkey_extra(c)')", "0007_sample")).not.toThrow(); expect(() => assertMigrationTextAllowed("select dblink_get_pkey ('c')", "0007_sample")).toThrow(/calls dblink_get_pkey/);
  });
});
