import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-role-programmer", () => {
  test("net-extract-work-role-programmer", () => {
    expect(validateUnderstood({ work: { role: "programmer" } }).work?.role).toBe("technical");
    expect(validateUnderstood({ work: { role: "design" } }).work?.role).toBe("design");
  });
});
