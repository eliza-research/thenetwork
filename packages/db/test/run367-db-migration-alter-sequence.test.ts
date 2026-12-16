import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-alter-sequence", () => {
  test("db-migration-alter-sequence", () => {
    expect(() => assertMigrationTextAllowed("alter sequence s restart with 1", "0007_sample")).toThrow(/alters a sequence/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
