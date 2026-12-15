import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-gss-param", () => {
  test("db-withdevlock-gss-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?gssencmode=x`, async () => "ran")).rejects.toThrow(/gss/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?gssencmode=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
