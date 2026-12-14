import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-log-nonfunction", () => {
  test("db-migrate-log-nonfunction", async () => {
    await expect(migrate("postgres://u@localhost:1/db", { log: "verbose" as never })).rejects.toThrow(/log option/);
    await expect(migrate("postgres://u@localhost:1/db", { log: () => {} })).rejects.not.toThrow(/log option/);
  });
});
