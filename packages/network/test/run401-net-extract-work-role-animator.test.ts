import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-role-animator", () => {
  test("net-extract-work-role-animator", () => {
    expect(validateUnderstood({ work: { role: "animator" } }).work?.role).toBe("design");
    expect(validateUnderstood({ work: { role: "design" } }).work?.role).toBe("design");
  });
});
