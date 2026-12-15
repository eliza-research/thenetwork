import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-load-balance-hosts-param", () => {
  test("db-withdevlock-load-balance-hosts-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?load_balance_hosts=x`, async () => "ran")).rejects.toThrow(/load_balance_hosts/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?load_balance_hosts=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
