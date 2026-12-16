import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-publication", () => {
  test("db-migration-drop-publication", () => {
    expect(() => assertMigrationTextAllowed("drop publication pub", "0007_sample")).toThrow(/drops a publication/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
