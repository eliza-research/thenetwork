import { describe, expect, test } from "vitest";
import { cloneTestDb } from "../dev-pg.ts";

describe("db-clonetestdb-digit-name", () => {
  test("db-clonetestdb-digit-name", () => {
    await expect(cloneTestDb("123abc", { skipUp: true })).rejects.toThrow(/Invalid test database name/);
    await expect(cloneTestDb("9", { skipUp: true })).rejects.toThrow(/Invalid test database name/);
  });
});
