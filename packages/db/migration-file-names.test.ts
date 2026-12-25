import { describe, expect, test } from "vitest";
import { checkMigrationFileNames } from "./migrate.ts";

describe("checkMigrationFileNames near-miss names", () => {
  test("a migration name that would never run is refused, not skipped", () => {
    expect(() => checkMigrationFileNames(["0003_foo.sql "])).toThrow(/would never run/);
    expect(() => checkMigrationFileNames(["0003_foo.sql.bak"])).toThrow(/would never run/);
    expect(() => checkMigrationFileNames(["0003_Foo.sql"])).toThrow(/would never run/);
  });

  test("well-formed names and unrelated files pass", () => {
    expect(() => checkMigrationFileNames(["0003_foo.sql", "0010_bar_baz.sql", "README.md"])).not.toThrow();
  });
});
