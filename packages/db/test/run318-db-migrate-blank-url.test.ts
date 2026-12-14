import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-blank-url", () => {
  test("db-migrate-blank-url", () => {
    await expect(migrate("   ")).rejects.toThrow(/database url is required/);
    await expect(migrate("")).rejects.toThrow(/database url is required/);
  });
});
