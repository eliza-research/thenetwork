import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-opts-types", () => {
  test("db-migrate-opts-types", () => {
    await expect(migrate("postgres://localhost:1/db", { reset: "false" } as never)).rejects.toThrow(/reset must be a boolean/);
    await expect(migrate("postgres://localhost:1/db", { log: "verbose" } as never)).rejects.toThrow(/log must be a function/);
  });
});
