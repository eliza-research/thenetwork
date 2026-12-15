import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-fallback-application-name-param", () => {
  test("db-migrate-url-fallback-application-name-param", async () => {
    { await expect(migrate("postgres://u@localhost:1/db?fallback_application_name=psql")).rejects.toThrow(/fallback_application_name/); }
    { await expect(migrate("postgres://u@localhost:1/db?FALLBACK_APPLICATION_NAME=psql")).rejects.toThrow(/fallback_application_name/); }
    { await expect(migrate("host=localhost fallback_application_name=psql")).rejects.toThrow(/fallback_application_name/); }
    { await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/parameter/); }
  });
});
