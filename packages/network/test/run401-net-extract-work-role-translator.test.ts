import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-role-translator", () => {
  test("net-extract-work-role-translator", () => {
    expect(validateUnderstood({ work: { role: "translator" } }).work?.role).toBe("ops");
    expect(validateUnderstood({ work: { role: "design" } }).work?.role).toBe("design");
  });
});
