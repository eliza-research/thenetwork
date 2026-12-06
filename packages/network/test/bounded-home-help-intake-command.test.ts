import { describe, expect, test } from "vitest";
import { homeHelpPlanCode } from "../service/bounded-home-help-consent-command.ts";
import { boundedHomeHelpCommand } from "../service/bounded-home-help-intake.ts";

const id = "0f1e2d3c-4b5a-4968-8776-655443322110";
const code = homeHelpPlanCode(id);
const fields = "move furniture | Greenpoint | 2026-10-10T19:00Z | 2026-10-10T20:00Z | 30 | service unavailable";

describe("home-help intake command with a final mark", () => {
  test("an offer or a withdrawal that ends with a period or an exclamation mark is still that command", () => {
    for (const text of ["Offer home help.", "OFFER HOME HELP!", "offer home help ."]) {
      expect(boundedHomeHelpCommand(text)).toEqual({ kind: "offer" });
    }
    for (const text of ["Withdraw home help offer.", "WITHDRAW HOME HELP OFFER!"]) {
      expect(boundedHomeHelpCommand(text)).toEqual({ kind: "withdraw_offer" });
    }
  });

  test("a closure or a submission that ends with a period keeps its plan and fields", () => {
    expect(boundedHomeHelpCommand(`CLOSE HOME HELP ${code} 2.`)).toEqual({ kind: "close", id, revision: 2 });
    expect(boundedHomeHelpCommand(`SUBMIT HOME HELP | ${fields}.`)).toEqual(boundedHomeHelpCommand(`SUBMIT HOME HELP | ${fields}`));
    expect(boundedHomeHelpCommand(`SUBMIT HOME HELP | ${fields}`)).toMatchObject({ kind: "submit" });
  });

  test("only one final mark is read as the end", () => {
    expect(boundedHomeHelpCommand("Offer home help..")).toEqual({ kind: "invalid" });
    expect(boundedHomeHelpCommand("Offer home help?")).toEqual({ kind: "invalid" });
    expect(boundedHomeHelpCommand("She said offer home help.")).toBeUndefined();
  });
});
