import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-subscription", () => {
  test("db-migration-drop-subscription", () => {
    expect(() => assertMigrationTextAllowed("drop subscription sub", "0007_sample")).toThrow(/drops a subscription/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
