import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-sslcompression-param", () => {
  test("db-migrate-url-sslcompression-param", async () => {
    { await expect(migrate("postgres://u@localhost:1/db?sslcompression=1")).rejects.toThrow(/sslcompression/); }
    { await expect(migrate("postgres://u@localhost:1/db?SSLCOMPRESSION=x")).rejects.toThrow(/sslcompression/); }
    { await expect(migrate("host=localhost sslcompression=x")).rejects.toThrow(/sslcompression/); }
    { await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/parameter/); }
  });
});
