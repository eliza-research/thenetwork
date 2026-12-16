import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-role-salesperson", () => {
  test("net-extract-work-role-salesperson", () => {
    expect(validateUnderstood({ work: { role: "salesperson" } }).work?.role).toBe("gtm");
    expect(validateUnderstood({ work: { role: "design" } }).work?.role).toBe("design");
  });
});
