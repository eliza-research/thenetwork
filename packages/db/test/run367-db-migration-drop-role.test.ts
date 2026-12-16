import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-role", () => {
  test("db-migration-drop-role", () => {
    expect(() => assertMigrationTextAllowed("drop role app_user", "0007_sample")).toThrow(/drops a role/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
