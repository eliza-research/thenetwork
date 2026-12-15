import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-ssl-max-protocol-version-param", () => {
  test("db-migrate-ssl-max-protocol-version-param", async () => {
    { await expect(migrate("postgres://u@localhost:5432/db?ssl_max_protocol_version=x")).rejects.toThrow(/ssl_max_protocol_version/); }
    { await expect(migrate("postgres://u@localhost:5432/db?application_name=x")).rejects.not.toThrow(/ssl_max_protocol_version/); }
  });
});
