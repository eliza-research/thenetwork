import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-locktimeout-format", () => {
  test("db-migrate-locktimeout-format", () => {
    await expect(migrate("postgres://localhost:1/x", { lockTimeout: "5.5s" })).rejects.toThrow(/lockTimeout/);
    await expect(migrate("postgres://localhost:1/x", { lockTimeout: "-1" })).rejects.toThrow(/lockTimeout/);
    await expect(migrate("not-a-url", { lockTimeout: "5s" })).rejects.not.toThrow(/lockTimeout/);
  });
});
