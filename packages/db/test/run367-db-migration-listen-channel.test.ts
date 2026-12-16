import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-listen-channel", () => {
  test("db-migration-listen-channel", () => {
    expect(() => assertMigrationTextAllowed("listen app_events", "0007_sample")).toThrow(/listens on a channel/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
