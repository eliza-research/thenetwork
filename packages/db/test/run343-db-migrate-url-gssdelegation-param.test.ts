import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-gssdelegation-param", () => {
  test("db-migrate-url-gssdelegation-param", async () => {
    { await expect(migrate("postgres://u@localhost:1/db?gssdelegation=1")).rejects.toThrow(/gssdelegation/); }
    { await expect(migrate("postgres://u@localhost:1/db?GSSDELEGATION=1")).rejects.toThrow(/gssdelegation/); }
    { await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/parameter|channel binding|ssl|gss/); }
  });
});
