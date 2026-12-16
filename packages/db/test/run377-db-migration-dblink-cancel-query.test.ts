import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-dblink-cancel-query", () => {
  test("db-migration-dblink-cancel-query", () => {
    expect(() => assertMigrationTextAllowed("select dblink_cancel_query('c')", "0007_sample")).toThrow(/calls dblink_cancel_query/);
    expect(() => assertMigrationTextAllowed("select dblink_cancel_query /* comment */ ('c')", "0007_sample")).toThrow(/calls dblink_cancel_query/);
    expect(() => assertMigrationTextAllowed("select \"dblink_cancel_query\"('c')", "0007_sample")).toThrow(/calls dblink_cancel_query/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM dblink_cancel_query('c'); END $$", "0007_sample")).toThrow(/calls dblink_cancel_query/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM dblink_cancel_query(''x''); END'", "0007_sample")).toThrow(/calls dblink_cancel_query/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select dblink_cancel_query(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_cancel_query/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select dblink_cancel_' || 'query(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_cancel_query/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select dblink_cancel_query(''x'')'); END $$", "0007_sample")).toThrow(/calls dblink_cancel_query/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform dblink_cancel_query(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls dblink_cancel_query/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(100) || 'blink_cancel_query(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_cancel_query/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(100)||chr(98)||chr(108)||chr(105)||chr(110)||chr(107)||chr(95)||chr(99)||chr(97)||chr(110)||chr(99)||chr(101)||chr(108)||chr(95)||chr(113)||chr(117)||chr(101)||chr(114)||chr(121)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls dblink_cancel_query/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(100) || 'blink_cancel_query(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select dblink_cancel_query('c')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select dblink_cancel_query('c')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
