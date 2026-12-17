import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-role-editor", () => {
  test("net-extract-work-role-editor", () => {
    expect(validateUnderstood({ work: { role: "editor" } }).work?.role).toBe("design");
    expect(validateUnderstood({ work: { role: "design" } }).work?.role).toBe("design");
  });
});
