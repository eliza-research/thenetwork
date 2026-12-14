import { describe, expect, test } from "vitest";
import { auditRatings } from "../src/packs/dating/clef-fit/audit.ts";

describe("eng-audit-minn-nonfinite", () => {
  test("eng-audit-minn-nonfinite", () => {
    const members = [1, 2, 3].map(i => ({ id: `m${i}`, overall: i, group: "g" }));
    expect(auditRatings(members, { minN: NaN }).suppressed).toEqual({ g: 3 }); expect(auditRatings(members, { minN: NaN }).scores).toEqual({});
    expect(auditRatings(members, { minN: 2 }).scores.g?.n).toBe(3);
  });
});
