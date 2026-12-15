import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-sslrootcert-param", () => {
  test("db-withdevlock-sslrootcert-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?sslrootcert=/tmp/ca.pem`, async () => "ran")).rejects.toThrow(/sslrootcert/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?sslrootcert=/tmp/ca.pem", async () => "ran")).resolves.toBe("ran"); }
  });
});
