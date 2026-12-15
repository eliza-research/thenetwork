import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-krbsrvname-param", () => {
  test("db-withdevlock-krbsrvname-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?krbsrvname=x`, async () => "ran")).rejects.toThrow(/krbsrvname/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?krbsrvname=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
