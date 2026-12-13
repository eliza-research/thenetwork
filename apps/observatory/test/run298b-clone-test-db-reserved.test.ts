import { describe, expect, test } from "vitest";
import { cloneTestDb } from "../../../packages/db/dev-pg.ts";

describe("cloneTestDb reserved names", () => {
  test("refuses the dev, admin, template and test-template databases", async () => {
    await expect(cloneTestDb("network")).rejects.toThrow(/reserved database/);
    await expect(cloneTestDb("postgres")).rejects.toThrow(/reserved database/);
    await expect(cloneTestDb("template1")).rejects.toThrow(/reserved database/);
    await expect(cloneTestDb("thenetwork_test_template")).rejects.toThrow(/reserved database/);
  });
});
