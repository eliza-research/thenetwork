import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-role-copywriter", () => {
  test("net-extract-work-role-copywriter", () => {
    expect(validateUnderstood({ work: { role: "copywriter" } }).work?.role).toBe("design");
    expect(validateUnderstood({ work: { role: "design" } }).work?.role).toBe("design");
  });
});
