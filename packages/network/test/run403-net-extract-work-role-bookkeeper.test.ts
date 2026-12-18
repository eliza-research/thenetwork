import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-role-bookkeeper", () => {
  test("net-extract-work-role-bookkeeper", () => {
    expect(validateUnderstood({ work: { role: "bookkeeper" } }).work?.role).toBe("career");
    expect(validateUnderstood({ work: { role: "design" } }).work?.role).toBe("design");
  });
});
