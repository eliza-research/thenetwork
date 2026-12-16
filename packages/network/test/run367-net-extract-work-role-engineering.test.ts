import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-role-engineering", () => {
  test("net-extract-work-role-engineering", () => {
    expect(validateUnderstood({ work: { role: "engineering" } }).work?.role).toBe("technical");
    expect(validateUnderstood({ work: { role: "design" } }).work?.role).toBe("design");
  });
});
