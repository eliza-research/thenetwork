import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-tty-param", () => {
  test("db-migrate-url-tty-param", async () => {
    { await expect(migrate("postgres://u@localhost:1/db?tty=/dev/tty1")).rejects.toThrow(/tty/); }
    { await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/parameter/); }
  });
  test("run350 follow-up", async () => {
    await expect(migrate("postgres://u@localhost:1/db?TTY=x")).rejects.toThrow(/tty/);
    await expect(migrate("host=localhost tty=x")).rejects.toThrow(/tty/);
  });
});

