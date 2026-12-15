import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-servicefile-param", () => {
  test("db-withdevlock-servicefile-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?servicefile=x`, async () => "ran")).rejects.toThrow(/servicefile/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?servicefile=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
