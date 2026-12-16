import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-role-marketer", () => {
  test("net-extract-work-role-marketer", () => {
    expect(validateUnderstood({ work: { role: "marketer" } }).work?.role).toBe("gtm");
    expect(validateUnderstood({ work: { role: "design" } }).work?.role).toBe("design");
  });
});
