import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-role-developer", () => {
  test("net-extract-work-role-developer", () => {
    expect(validateUnderstood({ work: { role: "developer" } }).work?.role).toBe("technical");
    expect(validateUnderstood({ work: { role: "design" } }).work?.role).toBe("design");
  });
});
