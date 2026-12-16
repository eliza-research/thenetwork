import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-role-designer", () => {
  test("net-extract-work-role-designer", () => {
    expect(validateUnderstood({ work: { role: "designer" } }).work?.role).toBe("design");
    expect(validateUnderstood({ work: { role: "product" } }).work?.role).toBe("product");
  });
});
