import { describe, expect, test } from "vitest";
import { devPgPort } from "../migrate.ts";

// OBSERVATORY_PG_PORT is copied from .env.example, whose optional values are empty lines:
// an empty value means "leave the default". A set value that is not a port must be refused
// where the variable is named, not read as NaN/0/65536 and baked into the dev connection
// URL (postgres://user@localhost:NaN/network) and the pg_ctl -p flag.
describe("devPgPort", () => {
  test("an unset or empty value leaves the default port", () => {
    expect(devPgPort(undefined)).toBe(54339);
    expect(devPgPort("")).toBe(54339);
    expect(devPgPort("  ")).toBe(54339);
  });

  test("a stated port is used, padding included", () => {
    expect(devPgPort("54339")).toBe(54339);
    expect(devPgPort(" 15432 ")).toBe(15432);
    expect(devPgPort("1")).toBe(1);
    expect(devPgPort("65535")).toBe(65535);
  });

  test("a value that is not a port is refused by name", () => {
    for (const raw of ["abc", "0", "-1", "65536", "54339.5", "54_339", "0x10", "1e4", "+54339"]) {
      expect(() => devPgPort(raw), raw).toThrow(/OBSERVATORY_PG_PORT must be a port number/);
    }
  });
});
