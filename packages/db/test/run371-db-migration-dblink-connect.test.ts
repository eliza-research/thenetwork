import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-dblink-connect", () => {
  test("db-migration-dblink-connect", () => {
    expect(() => assertMigrationTextAllowed("select dblink_connect('host=x')", "0007_sample")).toThrow(/calls dblink_connect/);
    expect(() => assertMigrationTextAllowed("select dblink_connect /* comment */ ('host=x')", "0007_sample")).toThrow(/calls dblink_connect/);
    expect(() => assertMigrationTextAllowed("-- select dblink_connect('host=x')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select dblink_connect('host=x')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("select \"dblink_connect\"()", "0007_sample")).toThrow(/calls dblink_connect/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM dblink_connect(); END $$", "0007_sample")).toThrow(/calls dblink_connect/);
    expect(() => assertMigrationTextAllowed("DO 'BEGIN PERFORM dblink_connect(); END'", "0007_sample")).toThrow(/calls dblink_connect/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("select dblink_connect_u('x')", "0007_sample")).toThrow(/calls dblink_connect/);
  });
});
