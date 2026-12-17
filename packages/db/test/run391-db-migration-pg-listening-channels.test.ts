import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-listening-channels", () => {
  test("db-migration-pg-listening-channels", () => {
    expect(() => assertMigrationTextAllowed("select pg_listening_channels()", "0007_sample")).toThrow(/calls pg_listening_channels/);
    expect(() => assertMigrationTextAllowed("select pg_listening_channels /* comment */ ()", "0007_sample")).toThrow(/calls pg_listening_channels/);
    expect(() => assertMigrationTextAllowed("select \"pg_listening_channels\"()", "0007_sample")).toThrow(/calls pg_listening_channels/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_listening_channels(); END $$", "0007_sample")).toThrow(/calls pg_listening_channels/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_listening_channels(''x''); END'", "0007_sample")).toThrow(/calls pg_listening_channels/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_listening_channels(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_listening_channels/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_listening_' || 'channels(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_listening_channels/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_listening_channels(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_listening_channels/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_listening_channels(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_listening_channels/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_listening_channels(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_listening_channels/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(112)||chr(103)||chr(95)||chr(108)||chr(105)||chr(115)||chr(116)||chr(101)||chr(110)||chr(105)||chr(110)||chr(103)||chr(95)||chr(99)||chr(104)||chr(97)||chr(110)||chr(110)||chr(101)||chr(108)||chr(115)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls pg_listening_channels/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_listening_ channels ()'; END $$", "0007_sample")).toThrow(/calls pg_listening_channels/);
    expect(() => assertMigrationTextAllowed("select pg_listening_channels_extra()", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_listening_channels_extra()')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_listening_channels(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select pg_listening_channels()\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_listening_channels()')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %s()', 'pg_listening_channels'); END $$", "0007_sample")).toThrow(/calls pg_listening_channels/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %I()', 'pg_listening_channels'); END $$", "0007_sample")).toThrow(/calls pg_listening_channels/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %s(''x'')', 'pg_listening_channels'); END $$", "0007_sample")).toThrow(/calls pg_listening_channels/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select pg_listening_channels()'; END $$", "0007_sample")).toThrow(/calls pg_listening_channels/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select pg_listening_channels\\x28\\x29'; END $$", "0007_sample")).toThrow(/calls pg_listening_channels/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE ('select pg_listening_channels()'); END $$", "0007_sample")).toThrow(/calls pg_listening_channels/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as E'begin perform pg_listening_channels(); end' language plpgsql", "0007_sample")).toThrow(/calls pg_listening_channels/);
    expect(() => assertMigrationTextAllowed("insert into t values ($$select pg_listening_channels()$$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ($note$Example: pg_listening_channels()$note$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select my_pg_listening_channels()'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (format('select %s()', 'pg_listening_channels'))", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('insert into t values (%L)', 'pg_listening_channels()'); END $$", "0007_sample")).not.toThrow();
  });
});
