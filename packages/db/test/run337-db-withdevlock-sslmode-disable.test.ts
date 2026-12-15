import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-sslmode-disable", () => {
  test("db-withdevlock-sslmode-disable", async () => {
    await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?sslmode=disable`, async () => "ran")).rejects.toThrow(/disable ssl/);
    await expect(withDevMigrationLock("postgres://u@example.com:5432/db?sslmode=disable", async () => "ran")).resolves.toBe("ran");
    await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?sslmode=prefer&sslmode=disable`, async () => "ran")).rejects.toThrow(/disable ssl/); await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?sslmode=DISABLE`, async () => "ran")).rejects.toThrow(/disable ssl/);
  });
});
