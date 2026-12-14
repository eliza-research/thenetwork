import { describe, expect, test } from "vitest";
import { checkMigrationFileNames } from "../migrate.ts";

describe("db-checkfilenames-nonarray", () => {
  test("db-checkfilenames-nonarray", () => {
    expect(() => checkMigrationFileNames("0003_x.sql" as never)).toThrow(/array of file names/);
    expect(() => checkMigrationFileNames(["0003_x.sql"])).not.toThrow(); expect(() => checkMigrationFileNames(["bad.sql"])).toThrow(/do not match/);
  });
});
