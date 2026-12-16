import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-lo-import", () => {
  test("db-migration-lo-import", () => {
    expect(() => assertMigrationTextAllowed("select lo_import('/tmp/x')", "0007_sample")).toThrow(/calls lo_import/);
    expect(() => assertMigrationTextAllowed("select lo_import /* comment */ ('/tmp/x')", "0007_sample")).toThrow(/calls lo_import/);
    expect(() => assertMigrationTextAllowed("-- select lo_import('/tmp/x')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select lo_import('/tmp/x')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("select \"lo_import\"('/tmp/x')", "0007_sample")).toThrow(/calls lo_import/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM lo_import('/tmp/x'); END $$", "0007_sample")).toThrow(/calls lo_import/);
    expect(() => assertMigrationTextAllowed("DO 'BEGIN PERFORM lo_import('/tmp/x'); END'", "0007_sample")).toThrow(/calls lo_import/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
  });
});
