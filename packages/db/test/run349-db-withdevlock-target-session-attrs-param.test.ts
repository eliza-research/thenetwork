import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-target-session-attrs-param", () => {
  test("db-withdevlock-target-session-attrs-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?target_session_attrs=x`, async () => "ran")).rejects.toThrow(/target_session_attrs/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?target_session_attrs=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
