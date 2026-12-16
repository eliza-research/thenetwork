import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-terminate-backend", () => {
  test("db-migration-pg-terminate-backend", () => {
    expect(() => assertMigrationTextAllowed("select pg_terminate_backend(123)", "0007_sample")).toThrow(/calls pg_terminate_backend/);
    expect(() => assertMigrationTextAllowed("select pg_terminate_backend /* comment */ (123)", "0007_sample")).toThrow(/calls pg_terminate_backend/);
    expect(() => assertMigrationTextAllowed("-- select pg_terminate_backend(123)\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_terminate_backend(123)')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("select \"pg_terminate_backend\"(123)", "0007_sample")).toThrow(/calls pg_terminate_backend/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_terminate_backend(123); END $$", "0007_sample")).toThrow(/calls pg_terminate_backend/);
    expect(() => assertMigrationTextAllowed("DO 'BEGIN PERFORM pg_terminate_backend(123); END'", "0007_sample")).toThrow(/calls pg_terminate_backend/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
  });
});
