import { describe, expect, test } from "vitest";
import { cloneTestDb } from "../dev-pg.ts";

describe("cloneTestDb database name", () => {
  test("a name longer than the Postgres identifier limit is refused before any drop", async () => {
    const name = `platform_test_123456_${"x".repeat(50)}`;
    expect(name.length).toBeGreaterThan(63);
    await expect(cloneTestDb(name, { skipUp: true })).rejects.toThrow("Invalid test database name");
  });
});
