import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-event-trigger", () => {
  test("db-migration-drop-event-trigger", () => {
    expect(() => assertMigrationTextAllowed("drop event trigger et", "0007_sample")).toThrow(/drops an event trigger/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
