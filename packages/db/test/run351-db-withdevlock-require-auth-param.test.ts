import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-require-auth-param", () => {
  test("db-withdevlock-require-auth-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?require_auth=x`, async () => "ran")).rejects.toThrow(/require_auth/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?require_auth=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
