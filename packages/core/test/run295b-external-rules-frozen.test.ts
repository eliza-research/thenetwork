import { describe, expect, test } from "vitest";
import { ALLOWED_EXTERNAL_HOSTS, ALLOWED_EXTERNAL_RULES, validateExternalUrl } from "../src/externalRecs.ts";

describe("external URL allowlist is frozen", () => {
  test("pushing a rule or rewriting a host through the export does not widen the allowlist", () => {
    expect(Object.isFrozen(ALLOWED_EXTERNAL_RULES)).toBe(true);
    expect(Object.isFrozen(ALLOWED_EXTERNAL_HOSTS)).toBe(true);
    for (const rule of ALLOWED_EXTERNAL_RULES) expect(Object.isFrozen(rule)).toBe(true);
    try { (ALLOWED_EXTERNAL_RULES as { host: RegExp }[]).push({ host: /^evil\.example$/i }); } catch { /* frozen */ }
    try { (ALLOWED_EXTERNAL_RULES[0] as { host: RegExp }).host = /^evil\.example$/i; } catch { /* frozen */ }
    expect(validateExternalUrl("https://evil.example/find/")).toBeNull();
    expect(validateExternalUrl("https://www.meetup.com/find/")).not.toBeNull();
  });
});
