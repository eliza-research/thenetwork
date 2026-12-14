import { describe, expect, test } from "vitest";
import { cloneTestDb } from "../dev-pg.ts";

describe("db-clonetestdb-opts-array", () => {
  test("db-clonetestdb-opts-array", async () => {
    await expect(cloneTestDb("run329_probe", [] as never)).rejects.toThrow(/options must be an object/);
    await expect(cloneTestDb("Bad Name", {})).rejects.toThrow(/Invalid test database name/);
  });
});
