import { describe, expect, test } from "vitest";
import { parseDevPgPort } from "./migrate.ts";

describe("parseDevPgPort", () => {
  test("an unset or empty value keeps the default and a plain decimal port is read", () => {
    expect(parseDevPgPort(undefined)).toBe(54339);
    expect(parseDevPgPort("")).toBe(54339);
    expect(parseDevPgPort(" 5544 ")).toBe(5544);
  });

  test("a non-decimal or out-of-range port is refused instead of becoming NaN or another port", () => {
    for (const raw of ["abc", "0x10", "1e3", "54339.5", "-1", "0", "65536", "99999999999999999999"]) {
      expect(() => parseDevPgPort(raw), raw).toThrow(/OBSERVATORY_PG_PORT/);
    }
  });
});
