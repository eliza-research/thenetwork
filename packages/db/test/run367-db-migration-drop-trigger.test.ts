import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-trigger", () => {
  test("db-migration-drop-trigger", () => {
    expect(() => assertMigrationTextAllowed("drop trigger trg on t", "0007_sample")).toThrow(/drops a trigger/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
