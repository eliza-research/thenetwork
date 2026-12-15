import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-password-param", () => {
  test("db-withdevlock-password-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?password=x`, async () => "ran")).rejects.toThrow(/password/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?password=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
