import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-sslpassword-param", () => {
  test("db-withdevlock-sslpassword-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?sslpassword=x`, async () => "ran")).rejects.toThrow(/sslpassword/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?sslpassword=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
