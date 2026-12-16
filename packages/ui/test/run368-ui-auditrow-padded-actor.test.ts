import { describe, expect, test } from "vitest";
import { auditRowActorOf } from "../src/components/console/AuditRow.tsx";

describe("ui-auditrow-padded-actor", () => {
  test("ui-auditrow-padded-actor", () => {
    expect(auditRowActorOf("  gondalLlL  ")).toBe("gondalLlL");
    expect(auditRowActorOf("gondalLlL")).toBe("gondalLlL"); expect(auditRowActorOf("drew")).toBe("drew");
  });
});
