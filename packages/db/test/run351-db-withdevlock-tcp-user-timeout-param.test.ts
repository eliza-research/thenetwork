import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-tcp-user-timeout-param", () => {
  test("db-withdevlock-tcp-user-timeout-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?tcp_user_timeout=x`, async () => "ran")).rejects.toThrow(/tcp_user_timeout/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?tcp_user_timeout=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
