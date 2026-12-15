import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-passfile-param", () => {
  test("db-migrate-url-passfile-param", async () => {
    await expect(migrate("postgres://u@localhost:1/db?passfile=/home/x/.pgpass")).rejects.toThrow(/passfile/);
    await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/passfile/);
    await expect(migrate("postgres://u@localhost:1/db?PASSFILE=/home/x/.pgpass")).rejects.toThrow(/passfile/); await expect(migrate("postgres://u@localhost:1/db?PassFile=/home/x/.pgpass")).rejects.toThrow(/passfile/);
  });
});
