import { describe, expect, test } from "vitest";
import { boundedHomeHelpConsentCommand, homeHelpPlanCode } from "../service/bounded-home-help-consent-command.ts";

// spec/homeHelpConsent.md, "A response belongs to the recipient of a delivered notice"
describe("home-help consent answer", () => {
  const id = "7a457330-6b92-49b3-a7bd-2156f9801fac";
  const code = homeHelpPlanCode(id);

  test("a polite answer still records the choice", () => {
    expect(boundedHomeHelpConsentCommand(`YES HOME HELP ${code} 2 please`)).toEqual({
      kind: "answer", id, revision: 2, decision: "accept",
    });
    expect(boundedHomeHelpConsentCommand(`No home help ${code} 2, thanks`)).toEqual({
      kind: "answer", id, revision: 2, decision: "decline",
    });
    expect(boundedHomeHelpConsentCommand(`withdraw home help ${code} 2, thank you so much!`)).toEqual({
      kind: "answer", id, revision: 2, decision: "withdraw",
    });
    expect(boundedHomeHelpConsentCommand(`please yes home help ${code} 2`)).toEqual({
      kind: "answer", id, revision: 2, decision: "accept",
    });
    expect(boundedHomeHelpConsentCommand(`Thank you very much, NO HOME HELP ${code} 2`)).toEqual({
      kind: "answer", id, revision: 2, decision: "decline",
    });
    expect(boundedHomeHelpConsentCommand(`HOME HELP ADDRESS ${code} 2 please`)).toEqual({
      kind: "address", id, revision: 2,
    });
    expect(boundedHomeHelpConsentCommand(`Please home help address ${code} 2`)).toEqual({
      kind: "address", id, revision: 2,
    });
  });

  test("a quote, a condition or extra words do not answer", () => {
    expect(boundedHomeHelpConsentCommand(`she said yes home help ${code} 2 please`)).toBeUndefined();
    expect(boundedHomeHelpConsentCommand(`if I say yes home help ${code} 2 please`)).toBeUndefined();
    expect(boundedHomeHelpConsentCommand(`YES HOME HELP ${code} 2 please tomorrow`)).toEqual({ kind: "invalid" });
    expect(boundedHomeHelpConsentCommand(`YES HOME HELP ${code} 2 please?`)).toEqual({ kind: "invalid" });
    expect(boundedHomeHelpConsentCommand("WITHDRAW HOME HELP OFFER please")).toBeUndefined();
  });
});
