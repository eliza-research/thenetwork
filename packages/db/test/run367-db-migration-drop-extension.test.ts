import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-extension", () => {
  test("db-migration-drop-extension", () => {
    expect(() => assertMigrationTextAllowed("drop extension pgcrypto", "0007_sample")).toThrow(/drops an extension/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
