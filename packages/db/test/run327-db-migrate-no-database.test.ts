import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-no-database", () => {
  test("db-migrate-no-database", async () => {
    await expect(migrate("postgres://localhost:1")).rejects.toThrow(/name its database/); await expect(migrate("postgres://localhost:1/")).rejects.toThrow(/name its database/); await expect(migrate("postgres://localhost:1/db?dbname=other")).rejects.toThrow(/name its database/);
    const err = await migrate("postgres://localhost:1/db").catch((e: unknown) => e); expect(String(err)).not.toContain("name its database");
  });
});
