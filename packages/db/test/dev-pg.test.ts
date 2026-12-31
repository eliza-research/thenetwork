import { describe, expect, test } from "vitest";
import { cloneTestDb } from "../dev-pg.ts";

describe("cloneTestDb name guard", () => {
  test("refuses the system, dev, and template database names before touching Postgres", async () => {
    // Validation runs before devPgUp/drop, so these reject without a running cluster.
    for (const name of ["postgres", "template0", "template1", "network", "thenetwork_test_template"]) {
      await expect(cloneTestDb(name)).rejects.toThrow(`Invalid test database name: ${name}`);
    }
  });

  test("refuses a leading-digit name that is not a valid unquoted identifier", async () => {
    await expect(cloneTestDb("123abc")).rejects.toThrow("Invalid test database name: 123abc");
  });
});
