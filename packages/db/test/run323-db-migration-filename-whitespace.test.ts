import { describe, expect, test } from "vitest";
import { checkMigrationFileNames } from "../migrate.ts";

describe("db-migration-filename-whitespace", () => {
  test("db-migration-filename-whitespace", () => {
    expect(() => checkMigrationFileNames(["0003_foo.sql "])).toThrow(/would never run/);
    expect(() => checkMigrationFileNames([".0003_foo.sql"])).toThrow(/would never run/);
    expect(() => checkMigrationFileNames(["0003_foo.sql"])).not.toThrow();
  });
});
