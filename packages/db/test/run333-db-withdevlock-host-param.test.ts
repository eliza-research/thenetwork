import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-host-param", () => {
  test("db-withdevlock-host-param", async () => {
    let called = false; await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?host=evil.example`, async () => { called = true; })).rejects.toThrow(/host/); expect(called).toBe(false);
    await expect(withDevMigrationLock("postgres://u@localhost:1/db", async () => 42)).resolves.toBe(42);
  });
});
