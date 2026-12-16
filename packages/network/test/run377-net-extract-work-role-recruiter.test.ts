import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-role-recruiter", () => {
  test("net-extract-work-role-recruiter", () => {
    expect(validateUnderstood({ work: { role: "recruiter" } }).work?.role).toBe("gtm");
    expect(validateUnderstood({ work: { role: "design" } }).work?.role).toBe("design");
  });
});
