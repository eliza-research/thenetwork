import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-keepalives-idle-param", () => {
  test("db-withdevlock-keepalives-idle-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?keepalives_idle=x`, async () => "ran")).rejects.toThrow(/keepalives_idle/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?keepalives_idle=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
