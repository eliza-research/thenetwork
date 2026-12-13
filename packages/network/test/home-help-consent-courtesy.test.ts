import { describe, expect, test } from "vitest";
import { boundedHomeHelpConsentCommand, homeHelpPlanCode } from "../service/bounded-home-help-consent-command.ts";

const id = "0f1e2d3c-4b5a-4968-8776-655443322110";
const code = homeHelpPlanCode(id);

describe("home-help consent courtesy", () => {
  test("please and thanks around an answer or address command keep it", () => {
    expect(boundedHomeHelpConsentCommand(`YES HOME HELP ${code} 2 please`))
      .toEqual({ kind: "answer", id, revision: 2, decision: "accept" });
    expect(boundedHomeHelpConsentCommand(`please NO HOME HELP ${code} 2`))
      .toEqual({ kind: "answer", id, revision: 2, decision: "decline" });
    expect(boundedHomeHelpConsentCommand(`HOME HELP ADDRESS ${code} 2, thanks`))
      .toEqual({ kind: "address", id, revision: 2 });
    expect(boundedHomeHelpConsentCommand(`YES HOME HELP ${code}`)).toEqual({ kind: "invalid" });
  });
});
