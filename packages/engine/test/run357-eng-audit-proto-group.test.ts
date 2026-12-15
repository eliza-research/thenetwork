import { describe, expect, test } from "vitest";
import { auditRatings } from "../src/packs/dating/clef-fit/audit.ts";

describe("eng-audit-proto-group", () => {
  test("eng-audit-proto-group", () => {
    const members = [{ id: "a", overall: 1, group: "__proto__" }, { id: "b", overall: 2, group: "x" }];
    expect(auditRatings(members, { minN: 5 }).suppressed["__proto__"]).toBe(1);
    expect(auditRatings(members, { minN: 1 }).scores["__proto__"]?.n).toBe(1);
  });
});
