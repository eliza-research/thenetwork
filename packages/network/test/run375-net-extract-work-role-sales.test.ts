import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-role-sales", () => {
  test("net-extract-work-role-sales", () => {
    expect(validateUnderstood({ work: { role: "sales" } }).work?.role).toBe("gtm");
    expect(validateUnderstood({ work: { role: "design" } }).work?.role).toBe("design");
  });
});
