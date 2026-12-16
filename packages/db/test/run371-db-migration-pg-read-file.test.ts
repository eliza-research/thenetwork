import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-read-file", () => {
  test("db-migration-pg-read-file", () => {
    expect(() => assertMigrationTextAllowed("select pg_read_file('x')", "0007_sample")).toThrow(/calls pg_read_file/);
    expect(() => assertMigrationTextAllowed("select pg_read_file /* comment */ ('x')", "0007_sample")).toThrow(/calls pg_read_file/);
    expect(() => assertMigrationTextAllowed("-- select pg_read_file('x')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_read_file('x')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("select \"pg_read_file\"('/tmp/x')", "0007_sample")).toThrow(/calls pg_read_file/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_read_file('/tmp/x'); END $$", "0007_sample")).toThrow(/calls pg_read_file/);
    expect(() => assertMigrationTextAllowed("DO 'BEGIN PERFORM pg_read_file('/tmp/x'); END'", "0007_sample")).toThrow(/calls pg_read_file/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
  });
});
