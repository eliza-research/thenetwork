import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-oauth-client-id-param", () => {
  test("db-withdevlock-oauth-client-id-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?oauth_client_id=x`, async () => "ran")).rejects.toThrow(/oauth_client_id/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?oauth_client_id=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
