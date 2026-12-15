import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-port-param", () => {
  test("db-migrate-url-port-param", async () => {
    { await expect(migrate("postgres://u@localhost:1/db?port=5432")).rejects.toThrow(/port parameter/); }
    { await expect(migrate("postgres://u@localhost:1/db?PORT=5432")).rejects.toThrow(/port parameter/); }
    { await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/parameter|channel binding|ssl|gss/); }
  });
});
