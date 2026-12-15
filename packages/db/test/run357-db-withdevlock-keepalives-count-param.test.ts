import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-keepalives-count-param", () => {
  test("db-withdevlock-keepalives-count-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?keepalives_count=x`, async () => "ran")).rejects.toThrow(/keepalives_count/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?keepalives_count=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
