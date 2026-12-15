import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-client-encoding-param", () => {
  test("db-migrate-url-client-encoding-param", async () => {
    { await expect(migrate("postgres://u@localhost:1/db?client_encoding=LATIN1")).rejects.toThrow(/client_encoding/); }
    { await expect(migrate("postgres://u@localhost:1/db?CLIENT_ENCODING=LATIN1")).rejects.toThrow(/client_encoding/); }
    { await expect(migrate("host=localhost client_encoding=LATIN1")).rejects.toThrow(/client_encoding/); }
    { await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/parameter/); }
  });
});
