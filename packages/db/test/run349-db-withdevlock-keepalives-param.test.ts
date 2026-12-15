import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-keepalives-param", () => {
  test("db-withdevlock-keepalives-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?keepalives=x`, async () => "ran")).rejects.toThrow(/keepalives/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?keepalives=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
