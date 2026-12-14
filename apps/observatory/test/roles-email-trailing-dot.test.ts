import { describe, expect, test } from "vitest";
import { parseRoles } from "../src/staff.ts";

describe("parseRoles email canonical form", () => {
  test("a trailing-dot domain keys the grant by the plain email", () => {
    expect(parseRoles("Ana@Example.org.:reviewer@slop").get("ana@example.org"))
      .toEqual([{ role: "reviewer", app: "slop" }]);
    expect(parseRoles("ana@example.org.:safety,ana@example.org:reviewer@slop").get("ana@example.org"))
      .toEqual([{ role: "safety", app: "*" }, { role: "reviewer", app: "slop" }]);
  });

  test("ordinary and malformed entries keep their reading", () => {
    expect(parseRoles("ana@example.org:safety").get("ana@example.org")).toEqual([{ role: "safety", app: "*" }]);
    expect(() => parseRoles("ana@b@example.org:safety")).toThrow(/bad entry/);
    expect(() => parseRoles("ana example.org:safety")).toThrow(/bad entry/);
    expect(() => parseRoles("ana@:safety")).toThrow(/bad entry/);
  });
});
