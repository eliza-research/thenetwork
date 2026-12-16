import { describe, expect, test } from "vitest";
import { boundedHomeHelpConsentCommand, homeHelpPlanCode } from "../service/bounded-home-help-consent-command.ts";

describe("boundedHomeHelpConsentCommand hyphen", () => {
  test("a hyphenated home-help reads like the spaced command", () => {
    const id = "123e4567-e89b-12d3-a456-426614174000";
    const code = homeHelpPlanCode(id);
    expect(boundedHomeHelpConsentCommand(`YES HOME-HELP ${code} 2`)).toEqual({ kind: "answer", id, revision: 2, decision: "accept" });
    expect(boundedHomeHelpConsentCommand(`NO HOME-HELP ${code} 2`)).toEqual({ kind: "answer", id, revision: 2, decision: "decline" });
    expect(boundedHomeHelpConsentCommand(`WITHDRAW HOME-HELP ${code} 2`)).toEqual({ kind: "answer", id, revision: 2, decision: "withdraw" });
    expect(boundedHomeHelpConsentCommand(`HOME-HELP ADDRESS ${code} 2`)).toEqual({ kind: "address", id, revision: 2 });
    expect(boundedHomeHelpConsentCommand(`YES HOME HELP ${code} 2`)).toEqual({ kind: "answer", id, revision: 2, decision: "accept" });
  });

  test("the offer phrase and a bare command keep their meaning", () => {
    expect(boundedHomeHelpConsentCommand("WITHDRAW HOME-HELP OFFER")).toBeUndefined();
    expect(boundedHomeHelpConsentCommand("YES HOME-HELP")).toEqual({ kind: "invalid" });
  });
});
