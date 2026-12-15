import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-sslrootcert-param", () => {
  test("db-migrate-url-sslrootcert-param", async () => {
    await expect(migrate("postgres://u@localhost:1/db?sslrootcert=x")).rejects.toThrow(/sslrootcert/);
    await expect(migrate("postgres://u@localhost:1/db?sslmode=require")).rejects.not.toThrow(/sslrootcert/);
  });
});
