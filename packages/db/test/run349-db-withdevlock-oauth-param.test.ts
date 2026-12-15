import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-oauth-param", () => {
  test("db-withdevlock-oauth-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?oauth_issuer=x`, async () => "ran")).rejects.toThrow(/oauth/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?oauth_issuer=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
