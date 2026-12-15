import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-gssencmode-prefer", () => {
  test("db-migrate-url-gssencmode-prefer", async () => {
    { await expect(migrate("postgres://u@localhost:1/db?gssencmode=prefer")).rejects.toThrow(/gssencmode/); }
    { await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/parameter|channel binding|ssl|gss/); }
  });
});
