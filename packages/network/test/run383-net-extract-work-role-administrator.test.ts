import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-role-administrator", () => {
  test("net-extract-work-role-administrator", () => {
    expect(validateUnderstood({ work: { role: "administrator" } }).work?.role).toBe("ops");
    expect(validateUnderstood({ work: { role: "design" } }).work?.role).toBe("design");
  });
});
