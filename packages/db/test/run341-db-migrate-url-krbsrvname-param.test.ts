import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-krbsrvname-param", () => {
  test("db-migrate-url-krbsrvname-param", async () => {
    await expect(migrate("postgres://u@localhost:1/db?krbsrvname=x")).rejects.toThrow(/krbsrvname/);
    await expect(migrate("postgres://u@localhost:1/db?sslmode=require")).rejects.not.toThrow(/krbsrvname/);
  });
});
