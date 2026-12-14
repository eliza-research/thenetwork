import { describe, expect, test } from "vitest";
import { checkMigrationFileNames } from "../migrate.ts";

describe("db-migration-filenames-trailing", () => {
  test("db-migration-filenames-trailing", () => {
    expect(() => checkMigrationFileNames(["0003_x.sql "])).toThrow(/never run/);
    expect(() => checkMigrationFileNames(["0003_x.sql.bak"])).toThrow(/never run/);
    expect(() => checkMigrationFileNames(["0003_x.sql", "README.md"])).not.toThrow();
  });
});
