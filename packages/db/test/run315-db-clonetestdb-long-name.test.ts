import { describe, expect, test } from "vitest";
import { cloneTestDb } from "../dev-pg.ts";

describe("db-clonetestdb-long-name", () => {
  test("db-clonetestdb-long-name", () => {
    await expect(cloneTestDb("a".repeat(64), { skipUp: true })).rejects.toThrow(/Invalid test database name/);
  });
});
