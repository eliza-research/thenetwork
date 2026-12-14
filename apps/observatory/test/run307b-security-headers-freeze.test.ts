import { describe, expect, test } from "vitest";
import { CONTROL_ROLES, SECURITY_HEADERS } from "../src/server.ts";

describe("security headers/control roles", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(SECURITY_HEADERS)).toBe(true);
    expect(Object.isFrozen(CONTROL_ROLES)).toBe(true);
  });
});
