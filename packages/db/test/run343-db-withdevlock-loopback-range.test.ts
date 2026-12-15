import { describe, expect, test } from "vitest";
import { DEV_PG_PORT, withDevMigrationLock } from "../migrate.ts";

describe("db-withdevlock-loopback-range", () => {
  test("another 127 spelling takes the lock path, a non-loopback host runs directly", async () => {
    let ran = false;
    await expect(withDevMigrationLock(`postgres://no_such_role_run344@127.0.0.2:${DEV_PG_PORT}/db`, async () => { ran = true; return "ran"; })).rejects.toThrow();
    expect(ran).toBe(false);
    await expect(withDevMigrationLock(`postgres://u@192.0.2.1:${DEV_PG_PORT}/db`, async () => "ran")).resolves.toBe("ran");
  });
});
