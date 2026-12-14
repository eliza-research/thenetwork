import { describe, expect, test } from "vitest";
import { cloneTestDb } from "../dev-pg.ts";

describe("db-clonetestdb-opts-null", () => {
  test("db-clonetestdb-opts-null", async () => {
    await expect(cloneTestDb("probe_db", null as never)).rejects.toThrow(/opts must be an object/);
    await expect(cloneTestDb("Probe-DB", null as never)).rejects.toThrow(/Invalid test database name/);
  });
});
