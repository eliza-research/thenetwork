import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-sslsni-param", () => {
  test("db-withdevlock-sslsni-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?sslsni=x`, async () => "ran")).rejects.toThrow(/sslsni/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?sslsni=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
