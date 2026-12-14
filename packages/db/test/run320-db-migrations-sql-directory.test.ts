import { describe, expect, test } from "vitest";
import { migrations } from "../migrate.ts";

describe("db-migrations-sql-directory", () => {
  test("db-migrations-sql-directory", async () => {
    // setup: a directory packages/db/migrations/0123_probe.sql exists for the test
    expect(() => migrations()).toThrow(/directories, not migration files/);
  });
});
