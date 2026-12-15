import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-sslmode-prefer", () => {
  test("db-migrate-url-sslmode-prefer", async () => {
    { await expect(migrate("postgres://u@localhost:1/db?sslmode=prefer")).rejects.toThrow(/sslmode/); }
    { await expect(migrate("postgres://u@localhost:1/db?sslmode=disable")).rejects.toThrow(/sslmode/); }
    { await expect(migrate("postgres://u@localhost:1/db?sslmode=require&sslmode=disable")).rejects.toThrow(/sslmode/); }
    { await expect(migrate("postgres://u@localhost:1/db?sslmode=allow")).rejects.toThrow(/sslmode/); }
    { await expect(migrate("postgres://u@localhost:1/db?sslmode=PREFER")).rejects.toThrow(/sslmode/); }
    { await expect(migrate("postgres://u@localhost:1/db?SSLMODE=prefer")).rejects.toThrow(/sslmode/); }
    { await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/parameter|channel binding|ssl|gss/); }
  });
});
