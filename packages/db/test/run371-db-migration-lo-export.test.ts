import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-lo-export", () => {
  test("db-migration-lo-export", () => {
    expect(() => assertMigrationTextAllowed("select lo_export(1, '/tmp/x')", "0007_sample")).toThrow(/calls lo_export/);
    expect(() => assertMigrationTextAllowed("select lo_export /* comment */ (1, '/tmp/x')", "0007_sample")).toThrow(/calls lo_export/);
    expect(() => assertMigrationTextAllowed("-- select lo_export(1, '/tmp/x')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select lo_export(1, '/tmp/x')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("select \"lo_export\"('/tmp/x')", "0007_sample")).toThrow(/calls lo_export/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM lo_export('/tmp/x'); END $$", "0007_sample")).toThrow(/calls lo_export/);
    expect(() => assertMigrationTextAllowed("DO 'BEGIN PERFORM lo_export('/tmp/x'); END'", "0007_sample")).toThrow(/calls lo_export/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
  });
});
