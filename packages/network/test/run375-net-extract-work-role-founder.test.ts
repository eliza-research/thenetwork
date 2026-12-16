import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-role-founder", () => {
  test("net-extract-work-role-founder", () => {
    expect(validateUnderstood({ work: { role: "founder" } }).work?.role).toBe("business");
    expect(validateUnderstood({ work: { role: "design" } }).work?.role).toBe("design");
  });
});
