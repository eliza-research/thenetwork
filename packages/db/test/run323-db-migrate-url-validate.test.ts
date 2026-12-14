import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-validate", () => {
  test("db-migrate-url-validate", () => {
    await expect(migrate("not-a-url")).rejects.toThrow(/invalid database url/);
    await expect(migrate("https://localhost/db")).rejects.toThrow(/postgres:\/\//);
  });
});
