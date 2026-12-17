import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-extension-config-dump", () => {
  test("db-migration-pg-extension-config-dump", () => {
    expect(() => assertMigrationTextAllowed("select pg_extension_config_dump('ext', '')", "0007_sample")).toThrow(/calls pg_extension_config_dump/);
    expect(() => assertMigrationTextAllowed("select pg_extension_config_dump /* comment */ ('ext', '')", "0007_sample")).toThrow(/calls pg_extension_config_dump/);
    expect(() => assertMigrationTextAllowed("select \"pg_extension_config_dump\"('ext', '')", "0007_sample")).toThrow(/calls pg_extension_config_dump/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_extension_config_dump('ext', ''); END $$", "0007_sample")).toThrow(/calls pg_extension_config_dump/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_extension_config_dump(''x''); END'", "0007_sample")).toThrow(/calls pg_extension_config_dump/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_extension_config_dump(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_extension_config_dump/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_extension_config_' || 'dump(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_extension_config_dump/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_extension_config_dump(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_extension_config_dump/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_extension_config_dump(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_extension_config_dump/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_extension_config_dump(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_extension_config_dump/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(112)||chr(103)||chr(95)||chr(101)||chr(120)||chr(116)||chr(101)||chr(110)||chr(115)||chr(105)||chr(111)||chr(110)||chr(95)||chr(99)||chr(111)||chr(110)||chr(102)||chr(105)||chr(103)||chr(95)||chr(100)||chr(117)||chr(109)||chr(112)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls pg_extension_config_dump/);
    expect(() => assertMigrationTextAllowed("select pg_extension_config_dump_extra('ext', '')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_extension_config_dump_extra('ext', '')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_extension_config_dump(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select pg_extension_config_dump('ext', '')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_extension_config_dump('ext', '')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_extension_config_ dump(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_extension_config_dump/);
  });
});
