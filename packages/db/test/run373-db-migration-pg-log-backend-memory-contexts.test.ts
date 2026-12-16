import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-log-backend-memory-contexts", () => {
  test("db-migration-pg-log-backend-memory-contexts", () => {
    expect(() => assertMigrationTextAllowed("select pg_log_backend_memory_contexts(123)", "0007_sample")).toThrow(/calls pg_log_backend_memory_contexts/);
    expect(() => assertMigrationTextAllowed("select pg_log_backend_memory_contexts /* comment */ (123)", "0007_sample")).toThrow(/calls pg_log_backend_memory_contexts/);
    expect(() => assertMigrationTextAllowed("select \"pg_log_backend_memory_contexts\"(123)", "0007_sample")).toThrow(/calls pg_log_backend_memory_contexts/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_log_backend_memory_contexts(123); END $$", "0007_sample")).toThrow(/calls pg_log_backend_memory_contexts/);
    expect(() => assertMigrationTextAllowed("DO 'BEGIN PERFORM pg_log_backend_memory_contexts(123); END'", "0007_sample")).toThrow(/calls pg_log_backend_memory_contexts/);
    expect(() => assertMigrationTextAllowed("-- select pg_log_backend_memory_contexts(123)\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_log_backend_memory_contexts(123)')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_log_backend_memory_contexts(''x''); END'", "0007_sample")).toThrow(/calls pg_log_backend_memory_contexts/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_log_backend_memory_contexts(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_log_backend_memory_contexts/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_log_backend_memory_' || 'contexts(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_log_backend_memory_contexts/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_log_backend_memory_contexts(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_log_backend_memory_contexts/);
  });
});
