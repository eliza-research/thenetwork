import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-application-name-param", () => {
  test("db-migrate-url-application-name-param", async () => {
    { await expect(migrate("postgres://u@localhost:1/db?application_name=psql")).rejects.toThrow(/application_name/); }
    { await expect(migrate("postgres://u@localhost:1/db?APPLICATION_NAME=psql")).rejects.toThrow(/application_name/); }
    { await expect(migrate("host=localhost application_name=psql")).rejects.toThrow(/application_name/); }
    { await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/parameter/); }
  });
});
