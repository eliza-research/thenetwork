import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-locktimeout-zero", () => {
  test("db-locktimeout-zero", async () => {
    await expect(migrate("postgres://u@localhost:1/db", { lockTimeout: "0" })).rejects.toThrow(/lockTimeout/);
    await expect(migrate("postgres://u@localhost:1/db", { lockTimeout: "0s" })).rejects.toThrow(/lockTimeout/);
    await expect(migrate("postgres://u@localhost:1/db", { lockTimeout: "5s; drop" })).rejects.toThrow(/lockTimeout/);
  });
});
