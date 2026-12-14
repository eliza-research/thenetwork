import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-port", () => {
  test("db-migrate-url-port", async () => {
    await expect(migrate("postgres://localhost:0/db")).rejects.toThrow(/port/); await expect(migrate("postgres://localhost:99999/db")).rejects.toThrow(/url/);
    await expect(migrate("postgres://localhost:1/db")).rejects.not.toThrow(/port/);
  });
});
