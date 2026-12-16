import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-listen-channel", () => {
  test("db-migration-listen-channel", () => {
    expect(() => assertMigrationTextAllowed("listen app_events", "0007_sample")).toThrow(/listens on a channel/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed('LISTEN "app_events"', "0007_sample")).toThrow(/listens on a channel/);
    expect(() => assertMigrationTextAllowed("listen/*c*/app_events", "0007_sample")).toThrow(/listens on a channel/);
    expect(() => assertMigrationTextAllowed("-- listen app_events later\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('listen app_events')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table listenfoo (id int)", "0007_sample")).not.toThrow();
  });
});
