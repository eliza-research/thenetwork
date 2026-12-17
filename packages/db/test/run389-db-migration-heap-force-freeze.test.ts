import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-heap-force-freeze", () => {
  test("db-migration-heap-force-freeze", () => {
    expect(() => assertMigrationTextAllowed("select heap_force_freeze('t', ARRAY['(0,1)'::tid])", "0007_sample")).toThrow(/calls heap_force_freeze/);
    expect(() => assertMigrationTextAllowed("select heap_force_freeze /* comment */ ('t', ARRAY['(0,1)'::tid])", "0007_sample")).toThrow(/calls heap_force_freeze/);
    expect(() => assertMigrationTextAllowed("select \"heap_force_freeze\"('t', ARRAY['(0,1)'::tid])", "0007_sample")).toThrow(/calls heap_force_freeze/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM heap_force_freeze('t', ARRAY['(0,1)'::tid]); END $$", "0007_sample")).toThrow(/calls heap_force_freeze/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM heap_force_freeze(''x''); END'", "0007_sample")).toThrow(/calls heap_force_freeze/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select heap_force_freeze(''x'')'; END $$", "0007_sample")).toThrow(/calls heap_force_freeze/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select heap_force_' || 'freeze(''x'')'; END $$", "0007_sample")).toThrow(/calls heap_force_freeze/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select heap_force_freeze(''x'')'); END $$", "0007_sample")).toThrow(/calls heap_force_freeze/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform heap_force_freeze(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls heap_force_freeze/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(104) || 'eap_force_freeze(''x'')'; END $$", "0007_sample")).toThrow(/calls heap_force_freeze/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(104)||chr(101)||chr(97)||chr(112)||chr(95)||chr(102)||chr(111)||chr(114)||chr(99)||chr(101)||chr(95)||chr(102)||chr(114)||chr(101)||chr(101)||chr(122)||chr(101)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls heap_force_freeze/);
    expect(() => assertMigrationTextAllowed("select heap_force_freeze_extra('t', ARRAY['(0,1)'::tid])", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select heap_force_freeze_extra('t', ARRAY['(0,1)'::tid])')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(104) || 'eap_force_freeze(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select heap_force_freeze('t', ARRAY['(0,1)'::tid])\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select heap_force_freeze('t', ARRAY['(0,1)'::tid])')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select heap_force_ freeze(''x'')'; END $$", "0007_sample")).toThrow(/calls heap_force_freeze/);
  });
});
