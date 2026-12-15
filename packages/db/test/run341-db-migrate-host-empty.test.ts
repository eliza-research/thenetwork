import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-host-empty", () => {
  test("db-migrate-host-empty", async () => {
    await expect(migrate("postgres:///db")).rejects.toThrow(/name a host/);
    await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/name a host/);
    await expect(migrate("not a url")).rejects.toThrow(/name a host/);
    await expect(migrate("")).rejects.toThrow(/name a host/);
  });
});
