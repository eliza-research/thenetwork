import { describe, expect, test } from "vitest";
import { boundedHomeHelpConsentCommand, homeHelpPlanCode } from "../service/bounded-home-help-consent-command.ts";

const id = "0f1e2d3c-4b5a-4968-8776-655443322110";
const code = homeHelpPlanCode(id);

describe("home-help consent non-breaking spaces", () => {
  test("a copied command whose spaces became non-breaking still answers", () => {
    expect(boundedHomeHelpConsentCommand(`YES\u00a0HOME\u00a0HELP\u00a0${code}\u00a02`))
      .toEqual({ kind: "answer", id, revision: 2, decision: "accept" });
    expect(boundedHomeHelpConsentCommand(`HOME\u202fHELP ADDRESS ${code} 2`))
      .toEqual({ kind: "address", id, revision: 2 });
    expect(boundedHomeHelpConsentCommand(`YES HOME HELP ${code} 2`))
      .toEqual({ kind: "answer", id, revision: 2, decision: "accept" });
  });
});
