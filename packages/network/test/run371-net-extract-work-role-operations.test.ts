import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-role-operations", () => {
  test("net-extract-work-role-operations", () => {
    expect(validateUnderstood({ work: { role: "operations" } }).work?.role).toBe("ops");
    expect(validateUnderstood({ work: { role: "product" } }).work?.role).toBe("product");
  });
});
