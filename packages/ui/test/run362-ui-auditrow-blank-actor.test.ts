import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/console/AuditRow.tsx", import.meta.url), "utf8");

describe("ui-auditrow-blank-actor", () => {
  test("ui-auditrow-blank-actor", () => {
    { expect(source).toContain("actor.trim()"); }
    { expect(source).toContain("AuditRow"); }
  });
});
