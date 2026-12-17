import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-role-scientist", () => {
  test("net-extract-work-role-scientist", () => {
    expect(validateUnderstood({ work: { role: "scientist" } }).work?.role).toBe("technical");
    expect(validateUnderstood({ work: { role: "design" } }).work?.role).toBe("design");
  });
});
