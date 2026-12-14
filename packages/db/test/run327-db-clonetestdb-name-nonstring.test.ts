import { describe, expect, test } from "vitest";
import { cloneTestDb } from "../dev-pg.ts";

describe("db-clonetestdb-name-nonstring", () => {
  test("db-clonetestdb-name-nonstring", async () => {
    await expect(cloneTestDb(null as never, { skipUp: true })).rejects.toThrow(/Invalid test database name/); await expect(cloneTestDb(undefined as never, { skipUp: true })).rejects.toThrow(/Invalid test database name/);
    await expect(cloneTestDb("Bad Name", { skipUp: true })).rejects.toThrow(/Invalid test database name/);
  });
});
