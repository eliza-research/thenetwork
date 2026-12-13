import { describe, expect, test } from "vitest";
import { CONTRIBUTOR_ROLES } from "../src/types.ts";

describe("contributor roles are immutable", () => {
  test("roles cannot be added or removed through the export", () => {
    expect(() => (CONTRIBUTOR_ROLES as Set<string>).add("admin")).toThrow();
    expect(() => (CONTRIBUTOR_ROLES as Set<string>).delete("host")).toThrow();
    expect(CONTRIBUTOR_ROLES.has("host")).toBe(true);
  });
});
