import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-host-param", () => {
  test("db-migrate-host-param", async () => {
    await expect(migrate("postgres://localhost:1/db?host=evil.example")).rejects.toThrow(/host or hostaddr/);
    await expect(migrate("postgres://localhost:1/db?HOST=evil.example")).rejects.toThrow(/host or hostaddr/);
    await expect(migrate("postgres://localhost:1/db?port=9999")).rejects.toThrow(/host or hostaddr/);
    const plain = await migrate("postgres://localhost:1/db?sslmode=require").then(() => "resolved", (error: Error) => error.message);
    expect(plain).not.toContain("host or hostaddr");
  });
});
