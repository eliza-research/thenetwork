import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-tty-param", () => {
  test("db-withdevlock-tty-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?tty=x`, async () => "ran")).rejects.toThrow(/tty/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?tty=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
