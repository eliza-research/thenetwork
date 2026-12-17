import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-control-checkpoint", () => {
  test("db-migration-pg-control-checkpoint", () => {
    expect(() => assertMigrationTextAllowed("select pg_control_checkpoint()", "0007_sample")).toThrow(/calls pg_control_checkpoint/);
    expect(() => assertMigrationTextAllowed("select pg_control_checkpoint /* comment */ ()", "0007_sample")).toThrow(/calls pg_control_checkpoint/);
    expect(() => assertMigrationTextAllowed("select \"pg_control_checkpoint\"()", "0007_sample")).toThrow(/calls pg_control_checkpoint/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_control_checkpoint(); END $$", "0007_sample")).toThrow(/calls pg_control_checkpoint/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_control_checkpoint(''x''); END'", "0007_sample")).toThrow(/calls pg_control_checkpoint/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_control_checkpoint(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_control_checkpoint/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_control_' || 'checkpoint(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_control_checkpoint/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_control_checkpoint(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_control_checkpoint/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_control_checkpoint(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_control_checkpoint/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_control_checkpoint(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_control_checkpoint/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(112)||chr(103)||chr(95)||chr(99)||chr(111)||chr(110)||chr(116)||chr(114)||chr(111)||chr(108)||chr(95)||chr(99)||chr(104)||chr(101)||chr(99)||chr(107)||chr(112)||chr(111)||chr(105)||chr(110)||chr(116)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls pg_control_checkpoint/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_control_ checkpoint ()'; END $$", "0007_sample")).toThrow(/calls pg_control_checkpoint/);
    expect(() => assertMigrationTextAllowed("select pg_control_checkpoint_extra()", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_control_checkpoint_extra()')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_control_checkpoint(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select pg_control_checkpoint()\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_control_checkpoint()')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %s()', 'pg_control_checkpoint'); END $$", "0007_sample")).toThrow(/calls pg_control_checkpoint/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %I()', 'pg_control_checkpoint'); END $$", "0007_sample")).toThrow(/calls pg_control_checkpoint/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %s(''x'')', 'pg_control_checkpoint'); END $$", "0007_sample")).toThrow(/calls pg_control_checkpoint/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select pg_control_checkpoint()'; END $$", "0007_sample")).toThrow(/calls pg_control_checkpoint/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select pg_control_checkpoint\\x28\\x29'; END $$", "0007_sample")).toThrow(/calls pg_control_checkpoint/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE ('select pg_control_checkpoint()'); END $$", "0007_sample")).toThrow(/calls pg_control_checkpoint/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as E'begin perform pg_control_checkpoint(); end' language plpgsql", "0007_sample")).toThrow(/calls pg_control_checkpoint/);
    expect(() => assertMigrationTextAllowed("insert into t values ($$select pg_control_checkpoint()$$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ($note$Example: pg_control_checkpoint()$note$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select my_pg_control_checkpoint()'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (format('select %s()', 'pg_control_checkpoint'))", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('insert into t values (%L)', 'pg_control_checkpoint()'); END $$", "0007_sample")).not.toThrow();
  });
});
