import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-max-protocol-version-param", () => {
  test("db-migrate-url-max-protocol-version-param", async () => {
    { await expect(migrate("postgres://u@localhost:1/db?max_protocol_version=3.0")).rejects.toThrow(/max_protocol_version/); }
    { await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/parameter/); }
  });
});
