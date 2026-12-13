import { describe, expect, test } from "vitest";
import { peonProbeText } from "../src/packs/business/copy.ts";
describe("peonProbeText blank activity", () => {
  test("blank activity falls back and a trailing full stop is not doubled", () => {
    expect(peonProbeText("   ")).toContain("hiring for a role that fits.");
    expect(peonProbeText("a designer.")).toContain("hiring for a designer. Want");
    expect(peonProbeText("a designer")).toContain("hiring for a designer. Want");
  });
});
