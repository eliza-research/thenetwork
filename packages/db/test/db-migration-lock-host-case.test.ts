import { describe, expect, test } from "vitest";
import { DEV_PG_PORT, withDevMigrationLock } from "../migrate.ts";

describe("db-migration-lock-host-case", () => {
  test("an upper-case or root-dotted localhost dev database takes the coordinator lock path", async () => {
    // A postgres: URL keeps the host's case, so LOCALHOST / localhost. name the
    // same dev cluster as localhost. Taking the lock path means the action does
    // not run when the coordinator connection cannot be made, instead of
    // running unlocked beside another process's schema change.
    for (const host of ["LOCALHOST", "LocalHost", "localhost."]) {
      let ran = false;
      await expect(
        withDevMigrationLock(`postgres://no_such_role_host_case@${host}:${DEV_PG_PORT}/db`, async () => {
          ran = true;
          return "ran";
        }),
      ).rejects.toThrow();
      expect(ran).toBe(false);
    }
  });

  test("a non-loopback host still runs directly", async () => {
    await expect(
      withDevMigrationLock(`postgres://u@example.com:${DEV_PG_PORT}/db`, async () => "ran"),
    ).resolves.toBe("ran");
  });
});
