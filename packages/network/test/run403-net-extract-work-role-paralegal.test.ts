import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-role-paralegal", () => {
  test("net-extract-work-role-paralegal", () => {
    expect(validateUnderstood({ work: { role: "paralegal" } }).work?.role).toBe("ops");
    expect(validateUnderstood({ work: { role: "design" } }).work?.role).toBe("design");
  });
});
