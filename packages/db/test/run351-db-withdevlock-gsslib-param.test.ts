import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-gsslib-param", () => {
  test("db-withdevlock-gsslib-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?gsslib=x`, async () => "ran")).rejects.toThrow(/gsslib/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?gsslib=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
