import { describe, expect, test } from "vitest";
import { buildC2paProvenance, isValidC2paProvenance } from "../src/video-outreach.ts";

describe("corp-c2pa-build-invalid-inputs", () => {
  test("corp-c2pa-build-invalid-inputs", () => {
    expect(() => buildC2paProvenance({ callId: " ", provider: "simli" as never, disclosureText: "AI agent", atMs: 1000 })).toThrow();
    expect(() => buildC2paProvenance({ callId: "c1", provider: "simli" as never, disclosureText: "AI agent", atMs: Number.NaN })).toThrow();
    expect(isValidC2paProvenance(buildC2paProvenance({ callId: "c1", provider: "simli" as never, disclosureText: "AI agent", atMs: 1000 }))).toBe(true);
  });
});
