import { describe, expect, test } from "vitest";
import { withDevMigrationLock } from "../migrate.ts";

describe("db-withdevlock-action-shape", () => {
  test("db-withdevlock-action-shape", async () => {
    await expect(withDevMigrationLock("postgres://example.com/db", null as never)).rejects.toThrow(/action must be a function/);
    await expect(withDevMigrationLock(42 as never, async () => "ok")).rejects.toThrow(/url must be/);
    await expect(withDevMigrationLock("postgres://example.com/db", async () => "ok")).resolves.toBe("ok");
  });
});
