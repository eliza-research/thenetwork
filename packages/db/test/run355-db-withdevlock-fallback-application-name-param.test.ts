import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-fallback-application-name-param", () => {
  test("db-withdevlock-fallback-application-name-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?fallback_application_name=x`, async () => "ran")).rejects.toThrow(/fallback_application_name/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?fallback_application_name=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
