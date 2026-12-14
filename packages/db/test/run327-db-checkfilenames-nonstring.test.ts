import { describe, expect, test } from "vitest";
import { checkMigrationFileNames } from "../migrate.ts";

describe("db-checkfilenames-nonstring", () => {
  test("db-checkfilenames-nonstring", () => {
    expect(() => checkMigrationFileNames([123] as never)).toThrow(/file names/); expect(() => checkMigrationFileNames(null as never)).toThrow(/file names/);
    expect(() => checkMigrationFileNames(["0003_probe.sql", "README.md"])).not.toThrow();
  });
});
