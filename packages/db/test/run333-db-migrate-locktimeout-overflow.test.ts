import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-locktimeout-overflow", () => {
  test("db-migrate-locktimeout-overflow", async () => {
    await expect(migrate("postgres://u@localhost:1/db", { lockTimeout: "999999999h" })).rejects.toThrow(/lockTimeout/);
    await expect(migrate("postgres://u@localhost:1/db", { lockTimeout: "60s" })).rejects.not.toThrow(/lockTimeout/);
  });
});
