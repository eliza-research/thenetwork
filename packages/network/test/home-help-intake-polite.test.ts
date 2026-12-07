import { describe, expect, test } from "vitest";
import { homeHelpPlanCode } from "../service/bounded-home-help-consent-command.ts";
import { boundedHomeHelpCommand } from "../service/bounded-home-help-intake.ts";

describe("home-help intake command with a polite frame", () => {
  const id = "0f1e2d3c-4b5a-4968-8776-655443322110";
  const code = homeHelpPlanCode(id);
  const fields = "move furniture | Greenpoint | 2026-10-10T19:00Z | 2026-10-10T20:00Z | 30 | service unavailable";

  test("a polite offer, withdrawal, closure, or submission still records the choice", () => {
    expect(boundedHomeHelpCommand("OFFER HOME HELP please")).toEqual({ kind: "offer" });
    expect(boundedHomeHelpCommand("please offer home help")).toEqual({ kind: "offer" });
    expect(boundedHomeHelpCommand("pls offer home help")).toEqual({ kind: "offer" });
    expect(boundedHomeHelpCommand("offer home help thx")).toEqual({ kind: "offer" });
    expect(boundedHomeHelpCommand("Offer home help, thanks")).toEqual({ kind: "offer" });
    expect(boundedHomeHelpCommand("Thank you so much, offer home help!")).toEqual({ kind: "offer" });
    expect(boundedHomeHelpCommand("WITHDRAW HOME HELP OFFER please")).toEqual({ kind: "withdraw_offer" });
    expect(boundedHomeHelpCommand("please withdraw home help offer")).toEqual({ kind: "withdraw_offer" });
    expect(boundedHomeHelpCommand(`CLOSE HOME HELP ${code} 2 please`)).toEqual({ kind: "close", id, revision: 2 });
    expect(boundedHomeHelpCommand(`please close home help ${code} 2`)).toEqual({ kind: "close", id, revision: 2 });
    expect(boundedHomeHelpCommand(`Close home help ${code} 2, thanks!`)).toEqual({ kind: "close", id, revision: 2 });
    expect(boundedHomeHelpCommand(`SUBMIT HOME HELP | ${fields} please`)).toMatchObject({ kind: "submit" });
    expect(boundedHomeHelpCommand(`please submit home help | ${fields}`)).toMatchObject({ kind: "submit" });
  });

  test("a quote, a condition, or extra words do not record the choice", () => {
    expect(boundedHomeHelpCommand("she said offer home help please")).toBeUndefined();
    expect(boundedHomeHelpCommand("if I offer home help please")).toBeUndefined();
    expect(boundedHomeHelpCommand("do not offer home help please")).toBeUndefined();
    expect(boundedHomeHelpCommand("OFFER HOME HELP please tomorrow")).toEqual({ kind: "invalid" });
    expect(boundedHomeHelpCommand("OFFER HOME HELP please?")).toEqual({ kind: "invalid" });
    expect(boundedHomeHelpCommand(`CLOSE HOME HELP ${code} 2 please tomorrow`)).toEqual({ kind: "invalid" });
  });
});
