import { describe, expect, test } from "vitest";
import { CONTROL_ROLES, SECURITY_HEADERS } from "../src/server.ts";

describe("security headers / control roles freeze", () => {
  test("the headers, role table and role lists are frozen", () => {
    expect(Object.isFrozen(SECURITY_HEADERS)).toBe(true);
    expect(Object.isFrozen(CONTROL_ROLES)).toBe(true);
    expect(Object.isFrozen(CONTROL_ROLES.lens)).toBe(true);
    expect(() => (SECURITY_HEADERS as Record<string, string>)["x-frame-options"] = "ALLOW").toThrow();
    expect(SECURITY_HEADERS["x-frame-options"]).toBe("DENY");
    expect(CONTROL_ROLES.lens).toEqual(["safety"]);
    expect(CONTROL_ROLES.matching).toEqual([]);
  });
});
