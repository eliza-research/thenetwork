import { describe, expect, test } from "vitest";
import { boundedHomeHelpConsentCommand, homeHelpPlanCode } from "../service/bounded-home-help-consent-command.ts";
describe("boundedHomeHelpConsentCommand punctuation", () => {
  test("a trailing comma does not void a yes", () => {
    const id = "123e4567-e89b-12d3-a456-426614174000";
    expect(boundedHomeHelpConsentCommand(`YES HOME HELP ${homeHelpPlanCode(id)} 2,`)).toEqual({ kind: "answer", id, revision: 2, decision: "accept" });
  });
});
