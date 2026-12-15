import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-multi-host", () => {
  test("db-migrate-url-multi-host", async () => {
    { await expect(migrate("postgres://u@localhost,otherhost/db")).rejects.toThrow(/multi-host/); }
    { await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/parameter/); }
  });
  test("run350 follow-up", async () => {
    await expect(migrate("postgres://u@localhost/db?host=otherhost,evilhost")).rejects.toThrow(/multi-host/);
    await expect(migrate("postgres://u@localhost/db?host=evilhost")).rejects.toThrow(/multi-host/);
    await expect(migrate("host=localhost,otherhost")).rejects.toThrow(/multi-host/);
  });
});

