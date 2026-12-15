import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-oauth-issuer-param", () => {
  test("db-withdevlock-oauth-issuer-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?oauth_issuer=x`, async () => "ran")).rejects.toThrow(/oauth_issuer/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?oauth_issuer=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
