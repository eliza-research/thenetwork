import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-host-param", () => {
  test("db-migrate-host-param", async () => {
    await expect(migrate("postgres://localhost:1/db?host=evil.example")).rejects.toThrow(/host or hostaddr/);
    const plain = await migrate("postgres://localhost:1/db").then(() => "resolved", (error: Error) => error.message);
    expect(plain).not.toContain("host or hostaddr");
  });
});
