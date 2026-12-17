import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-role-strategist", () => {
  test("net-extract-work-role-strategist", () => {
    expect(validateUnderstood({ work: { role: "strategist" } }).work?.role).toBe("business");
    expect(validateUnderstood({ work: { role: "design" } }).work?.role).toBe("design");
  });
});
