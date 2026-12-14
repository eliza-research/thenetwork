import { describe, expect, test } from "vitest";
import { resolveAllowedDevPgPort } from "./lib/emulate-stack.ts";

describe("resolveAllowedDevPgPort", () => {
  test("a non-decimal port spelling is refused", () => {
    for (const raw of ["0xd431", "5.4341e4", "+54341", "054341", "54341.0", "0b1101010000110001"]) {
      expect(() => resolveAllowedDevPgPort({ OBSERVATORY_PG_PORT: raw })).toThrow(/Invalid OBSERVATORY_PG_PORT/);
    }
  });

  test("a plain decimal port still reads", () => {
    expect(resolveAllowedDevPgPort({ OBSERVATORY_PG_PORT: "54341" })).toBe(54341);
    expect(resolveAllowedDevPgPort({ OBSERVATORY_PG_PORT: " 54341 " })).toBe(54341);
    expect(() => resolveAllowedDevPgPort({ OBSERVATORY_PG_PORT: "99999" })).toThrow(/Invalid OBSERVATORY_PG_PORT/);
  });
});
