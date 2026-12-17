import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-role-researcher", () => {
  test("net-extract-work-role-researcher", () => {
    expect(validateUnderstood({ work: { role: "researcher" } }).work?.role).toBe("technical");
    expect(validateUnderstood({ work: { role: "design" } }).work?.role).toBe("design");
  });
});
