import { describe, expect, test } from "vitest";
import { withDevMigrationLock } from "../migrate.ts";

describe("db-withdevlock-malformed-url", () => {
  test("db-withdevlock-malformed-url", async () => {
    await expect(withDevMigrationLock("not a url", async () => "ran")).rejects.toThrow(/coordinator url is malformed/); await expect(withDevMigrationLock("", async () => "ran")).rejects.toThrow(/malformed/);
    await expect(withDevMigrationLock("postgres://u@example.com:5432/db", async () => "ran")).resolves.toBe("ran");
    await expect(withDevMigrationLock("postgres://dev:s3cret@localhost:notaport/db", async () => "ran")).rejects.toThrow(/malformed/); await expect(withDevMigrationLock("postgres://dev:s3cret@localhost:notaport/db", async () => "ran")).rejects.not.toThrow(/s3cret/);
  });
});
