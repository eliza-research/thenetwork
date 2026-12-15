import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-gssencmode-disable", () => {
  test("db-migrate-url-gssencmode-disable", async () => {
    await expect(migrate("postgres://u@localhost:1/db?gssencmode=disable")).rejects.toThrow(/gss encryption/);
    await expect(migrate("postgres://u@localhost:1/db?gssencmode=prefer")).rejects.not.toThrow(/gss encryption/);
    await expect(migrate("postgres://u@localhost:1/db?gssencmode=prefer&gssencmode=disable")).rejects.toThrow(/gss encryption/);
  });
});
