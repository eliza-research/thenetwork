import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-gsslib-param", () => {
  test("db-migrate-url-gsslib-param", async () => {
    { await expect(migrate("postgres://u@localhost:1/db?gsslib=x")).rejects.toThrow(/gsslib/); }
    { await expect(migrate("postgres://u@localhost:1/db?GSSLIB=x")).rejects.toThrow(/gsslib/); }
    { await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/parameter|channel binding|ssl|gss/); }
  });
});
