import { describe, expect, test } from "vitest";
import { auditRatings } from "../src/packs/dating/clef-fit/audit.ts";

describe("eng-audit-duplicate-member", () => {
  test("eng-audit-duplicate-member", () => {
    const members = [{ id: "a", overall: 1, group: "x" }, { id: "a", overall: 1, group: "x" }, { id: "b", overall: 3, group: "x" }];
    expect(auditRatings(members, { minN: 1 }).members).toBe(2);
    expect(auditRatings(members, { minN: 1 }).scores.x?.n).toBe(2);
  });
});
