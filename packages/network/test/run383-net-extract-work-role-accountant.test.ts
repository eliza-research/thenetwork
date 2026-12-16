import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-role-accountant", () => {
  test("net-extract-work-role-accountant", () => {
    expect(validateUnderstood({ work: { role: "accountant" } }).work?.role).toBe("business");
    expect(validateUnderstood({ work: { role: "design" } }).work?.role).toBe("design");
  });
});
