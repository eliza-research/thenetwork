import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-user-param", () => {
  test("db-migrate-url-user-param", async () => {
    await expect(migrate("postgres://u@localhost:1/db?user=other")).rejects.toThrow(/user parameter/);
    await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/user parameter/);
  });
});
