import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-service-param", () => {
  test("db-migrate-url-service-param", async () => {
    await expect(migrate("postgres://u@localhost:1/db?service=evil")).rejects.toThrow(/service/); await expect(migrate("postgres://u@localhost:1/db?servicefile=/tmp/evil")).rejects.toThrow(/service/); await expect(migrate("host=localhost service=evil")).rejects.toThrow(/service/); await expect(migrate("host=localhost servicefile = /tmp/evil")).rejects.toThrow(/service/);
    await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/service/);
  });
});
