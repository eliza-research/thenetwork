import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-connect-timeout-param", () => {
  test("db-withdevlock-connect-timeout-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?connect_timeout=x`, async () => "ran")).rejects.toThrow(/connect_timeout/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?connect_timeout=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
