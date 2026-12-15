import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-ssl-min-protocol-version-param", () => {
  test("db-migrate-ssl-min-protocol-version-param", async () => {
    { await expect(migrate("postgres://u@localhost:5432/db?ssl_min_protocol_version=x")).rejects.toThrow(/ssl_min_protocol_version/); }
    { await expect(migrate("postgres://u@localhost:5432/db?application_name=x")).rejects.not.toThrow(/ssl_min_protocol_version/); }
  });
});
