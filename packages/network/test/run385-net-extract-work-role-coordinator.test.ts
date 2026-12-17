import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-role-coordinator", () => {
  test("net-extract-work-role-coordinator", () => {
    expect(validateUnderstood({ work: { role: "coordinator" } }).work?.role).toBe("ops");
    expect(validateUnderstood({ work: { role: "design" } }).work?.role).toBe("design");
  });
});
