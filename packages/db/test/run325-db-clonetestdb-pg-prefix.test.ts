import { describe, expect, test } from "vitest";
import { cloneTestDb } from "../dev-pg.ts";

describe("db-clonetestdb-pg-prefix", () => {
  test("db-clonetestdb-pg-prefix", async () => {
    await expect(cloneTestDb("pg_probe", { skipUp: true })).rejects.toThrow(/pg_ prefix/);
    await expect(cloneTestDb("Probe-DB", { skipUp: true })).rejects.toThrow(/Invalid test database name/);
  });
});
