import { describe, expect, test } from "vitest";
import { cloneTestDb } from "../dev-pg.ts";

describe("db-clonetestdb-reserved-names", () => {
  test("db-clonetestdb-reserved-names", async () => {
    await expect(cloneTestDb("network", { skipUp: true })).rejects.toThrow(/reserved/);
    await expect(cloneTestDb("thenetwork_test_template", { skipUp: true })).rejects.toThrow(/reserved/);
    await expect(cloneTestDb("postgres", { skipUp: true })).rejects.toThrow(/reserved/);
  });
});
