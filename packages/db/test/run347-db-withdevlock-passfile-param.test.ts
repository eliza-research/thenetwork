import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-passfile-param", () => {
  test("db-withdevlock-passfile-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?passfile=/tmp/pgpass`, async () => "ran")).rejects.toThrow(/passfile/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?passfile=/tmp/pgpass", async () => "ran")).resolves.toBe("ran"); }
  });
});
