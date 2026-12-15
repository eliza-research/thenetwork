import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-application-name-param", () => {
  test("db-withdevlock-application-name-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?application_name=x`, async () => "ran")).rejects.toThrow(/application_name/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?application_name=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
