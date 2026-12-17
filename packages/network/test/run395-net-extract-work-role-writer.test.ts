import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-role-writer", () => {
  test("net-extract-work-role-writer", () => {
    expect(validateUnderstood({ work: { role: "writer" } }).work?.role).toBe("design");
    expect(validateUnderstood({ work: { role: "design" } }).work?.role).toBe("design");
  });
});
