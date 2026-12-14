import { describe, expect, test } from "vitest";
import { cloneTestDb } from "../dev-pg.ts";

describe("db-clonetestdb-unknown-opts", () => {
  test("db-clonetestdb-unknown-opts", async () => {
    await expect(cloneTestDb("probe_db", { skipup: true } as never)).rejects.toThrow(/unknown option/);
    await expect(cloneTestDb("Bad Name", { skipUp: true })).rejects.toThrow(/Invalid test database name/);
  });
});
