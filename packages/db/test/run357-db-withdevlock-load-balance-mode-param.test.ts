import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-load-balance-mode-param", () => {
  test("db-withdevlock-load-balance-mode-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?load_balance_mode=x`, async () => "ran")).rejects.toThrow(/load_balance_mode/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?load_balance_mode=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
