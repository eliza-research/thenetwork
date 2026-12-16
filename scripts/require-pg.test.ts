import { describe, expect, test } from "vitest";
import { missingPg, networkSuitesSeePg } from "./require-pg.ts";

describe("require-pg guard", () => {
  test("networkSuitesSeePg is false with no Homebrew Postgres and no pg_ctl on PATH", () => {
    expect(
      networkSuitesSeePg(
        () => false,
        () => null,
      ),
    ).toBe(false);
  });

  test("networkSuitesSeePg sees a Homebrew postgresql@17", () => {
    expect(
      networkSuitesSeePg(
        p => p === "/opt/homebrew/opt/postgresql@17/bin/pg_ctl",
        () => null,
      ),
    ).toBe(true);
  });

  test("networkSuitesSeePg sees pg_ctl on PATH", () => {
    expect(
      networkSuitesSeePg(
        () => false,
        name => (name === "pg_ctl" ? "/usr/bin/pg_ctl" : null),
      ),
    ).toBe(true);
  });

  test("missingPg reports the network suites when they cannot see Postgres", async () => {
    await expect(missingPg([], false)).resolves.toEqual(["packages/network/test suites"]);
  });

  test("missingPg reports nothing when the network suites can see Postgres", async () => {
    await expect(missingPg([], true)).resolves.toEqual([]);
  });
});
