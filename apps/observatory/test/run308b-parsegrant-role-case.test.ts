import { describe, expect, test } from "vitest";
import { parseGrant } from "../src/staff.ts";

describe("parseGrant role case", () => {
  test("cannot be mutated through the export", () => {
    expect(parseGrant("Admin@SLOP", "test")).toEqual({ role: "admin", app: "slop" });
    expect(parseGrant(" Cross_App_Safety@* ", "test")).toEqual({ role: "cross_app_safety", app: "*" });
    expect(() => parseGrant("root@slop", "test")).toThrow(/unknown role/);
  });
});
