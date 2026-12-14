import { describe, expect, test } from "vitest";
import { withDevMigrationLock } from "../migrate.ts";

describe("db-withdevlock-scheme", () => {
  test("db-withdevlock-scheme", async () => {
    let called = false; await expect(withDevMigrationLock("ftp://localhost:54339/db", async () => { called = true; })).rejects.toThrow(/postgres/); expect(called).toBe(false);
    expect(await withDevMigrationLock("postgres://example.com:54339/db", async () => "ran")).toBe("ran");
  });
});
