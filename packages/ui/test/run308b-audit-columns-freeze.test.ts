import { describe, expect, test } from "vitest";
import { auditColumns } from "../src/components/console/AuditRow.tsx";

describe("console audit columns", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(auditColumns)).toBe(true);
  });
});
