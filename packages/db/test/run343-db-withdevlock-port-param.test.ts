import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-port-param", () => {
  test("db-withdevlock-port-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?port=9999`, async () => "ran")).rejects.toThrow(/port parameter/); }
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?PORT=9999`, async () => "ran")).rejects.toThrow(/port parameter/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db", async () => "ran")).resolves.toBe("ran"); }
  });
});
