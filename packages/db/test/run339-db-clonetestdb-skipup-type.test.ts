import { describe, expect, test } from "vitest";
import { cloneTestDb } from "../dev-pg.ts";

describe("db-clonetestdb-skipup-type", () => {
  test("db-clonetestdb-skipup-type", async () => {
    await expect(cloneTestDb("scratch_db", { skipUp: "false" } as never)).rejects.toThrow(/skipUp must be a boolean/);
    await expect(cloneTestDb("Bad Name", { skipUp: true })).rejects.toThrow(/Invalid test database name/);
  });
});
