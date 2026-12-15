import { describe, expect, test } from "vitest";
import { checkMigrationFileNames } from "../migrate.ts";

describe("db-checkfilenames-duplicate", () => {
  test("db-checkfilenames-duplicate", () => {
    { expect(() => checkMigrationFileNames(["0003_a.sql", "0003_a.sql"])).toThrow(/duplicate file names/); }
    { expect(() => checkMigrationFileNames(["0003_a.sql", "0004_b.sql"])).not.toThrow(); }
  });
});
