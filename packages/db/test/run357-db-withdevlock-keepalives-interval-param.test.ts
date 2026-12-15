import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-keepalives-interval-param", () => {
  test("db-withdevlock-keepalives-interval-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?keepalives_interval=x`, async () => "ran")).rejects.toThrow(/keepalives_interval/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?keepalives_interval=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
