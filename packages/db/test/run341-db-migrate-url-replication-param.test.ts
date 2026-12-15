import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-replication-param", () => {
  test("db-migrate-url-replication-param", async () => {
    await expect(migrate("postgres://u@localhost:1/db?replication=x")).rejects.toThrow(/replication/);
    await expect(migrate("postgres://u@localhost:1/db?sslmode=require")).rejects.not.toThrow(/replication/);
  });
});
