import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-hostaddr-param", () => {
  test("db-withdevlock-hostaddr-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?hostaddr=203.0.113.9`, async () => "ran")).rejects.toThrow(/hostaddr/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?hostaddr=203.0.113.9", async () => "ran")).resolves.toBe("ran"); }
  });
});
