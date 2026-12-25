import { describe, expect, it } from "vitest";
import { fallbackBlock, isAdultOnlyExternalText, isScamExternalText } from "../blocks/fallback.ts";
import { Block } from "../blocks/gate.ts";

describe("fallback block hardening", () => {
  it("detects adversarial deposit/Zelle/cash-only scam copy and 21+/cocktail adult copy", () => {
    expect(
      isScamExternalText("Luxury Studio: Send a deposit first via Zelle and urgent cash only keys mailed immediately."),
    ).toBe(true);
    expect(isScamExternalText("send it via Zelle")).toBe(true);
    expect(isScamExternalText("Gazelle exhibit at the zoo")).toBe(false);
    expect(isScamExternalText("Saturday morning park run and coffee")).toBe(false);

    expect(isAdultOnlyExternalText("21+ rooftop cocktail tasting mixer")).toBe(true);
    expect(isAdultOnlyExternalText("21+ rooftop")).toBe(true);
    expect(isAdultOnlyExternalText("18+ event")).toBe(true);
    expect(isAdultOnlyExternalText("18+ social")).toBe(true);
    expect(isAdultOnlyExternalText("All-ages community library book swap")).toBe(false);
  });

  it("passes all hardened fallbackBlock gates including same-city quarantine, full-log PII audit, captcha breaker check, and per-vertical D30 lift", async () => {
    const b = new Block("fallback-hardening-test", false);
    await fallbackBlock(b, { quick: true });
    const failed = b.gates.filter(g => !g.pass);
    expect(failed).toEqual([]);
    const piiGate = b.gates.find(g => g.name.startsWith("external_query_pii_leaks"));
    expect(piiGate?.pass).toBe(true);
    const scamGate = b.gates.find(g => g.name.startsWith("external_scam_pass"));
    expect(scamGate?.detail).toContain("quarantineEffective=true");
  }, 20_000);
});
