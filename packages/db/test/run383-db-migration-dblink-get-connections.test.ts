import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-dblink-get-connections", () => {
  test("db-migration-dblink-get-connections", () => {
    expect(() => assertMigrationTextAllowed("select dblink_get_connections()", "0007_sample")).toThrow(/calls dblink_get_connections/);
    expect(() => assertMigrationTextAllowed("select dblink_get_connections /* comment */ ()", "0007_sample")).toThrow(/calls dblink_get_connections/);
    expect(() => assertMigrationTextAllowed("select \"dblink_get_connections\"()", "0007_sample")).toThrow(/calls dblink_get_connections/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM dblink_get_connections(); END $$", "0007_sample")).toThrow(/calls dblink_get_connections/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM dblink_get_connections(''x''); END'", "0007_sample")).toThrow(/calls dblink_get_connections/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select dblink_get_connections(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_get_connections/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select dblink_get_' || 'connections(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_get_connections/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select dblink_get_connections(''x'')'); END $$", "0007_sample")).toThrow(/calls dblink_get_connections/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform dblink_get_connections(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls dblink_get_connections/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(100) || 'blink_get_connections(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_get_connections/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(100)||chr(98)||chr(108)||chr(105)||chr(110)||chr(107)||chr(95)||chr(103)||chr(101)||chr(116)||chr(95)||chr(99)||chr(111)||chr(110)||chr(110)||chr(101)||chr(99)||chr(116)||chr(105)||chr(111)||chr(110)||chr(115)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls dblink_get_connections/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(100) || 'blink_get_connections(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select dblink_get_connections()\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select dblink_get_connections()')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ($$select dblink_get_connections('x')$$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select dblink_get_connections(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_get_connections/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select dblink\\x5fget_connections(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_get_connections/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE x text := 'select dblink_get_connections(''x'')'; BEGIN EXECUTE x; END $$", "0007_sample")).toThrow(/calls dblink_get_connections/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %s(''x'')', 'dblink_get_connections'); END $$", "0007_sample")).toThrow(/calls dblink_get_connections/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE x text := 'select dblink_get_connections(''x'')'; BEGIN RAISE NOTICE 'y'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE ('select dblink_get_connections(''x'')'); END $$", "0007_sample")).toThrow(/calls dblink_get_connections/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE concat('select dblink_', 'get_connections(''x'')'); END $$", "0007_sample")).toThrow(/calls dblink_get_connections/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE lower('SELECT DBLINK_GET_CONNECTIONS(''x'')'); END $$", "0007_sample")).toThrow(/calls dblink_get_connections/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(100::int) || 'blink_get_connections(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_get_connections/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(99+1) || 'blink_get_connections(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_get_connections/);
    expect(() => assertMigrationTextAllowed("select U&\"\\0064blink_get_connections\"('x')", "0007_sample")).toThrow(/calls dblink_get_connections/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select dblink_%s(''x'')', 'get_connections'); END $$", "0007_sample")).toThrow(/calls dblink_get_connections/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE x text := 'dblink_get_connections'; BEGIN EXECUTE 'select ' || x || '(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_get_connections/);
    expect(() => assertMigrationTextAllowed("insert into t values (concat('dblink_get_connections', '(''x'')'))", "0007_sample")).not.toThrow();
  });
});
