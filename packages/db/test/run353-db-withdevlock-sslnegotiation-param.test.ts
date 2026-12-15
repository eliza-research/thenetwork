import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-sslnegotiation-param", () => {
  test("db-withdevlock-sslnegotiation-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?sslnegotiation=x`, async () => "ran")).rejects.toThrow(/sslnegotiation/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?sslnegotiation=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
