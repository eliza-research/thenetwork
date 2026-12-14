import { describe, expect, test } from "vitest";
import { boundedHomeHelpConsentCommand, homeHelpPlanCode } from "../service/bounded-home-help-consent-command.ts";

const id = "123e4567-e89b-12d3-a456-426614174000";
const code = homeHelpPlanCode(id);
const fullwidth = (s: string) => [...s].map((c) => (c === "_" ? "\uFF3F" : c === " " ? "\u3000" : String.fromCharCode(c.charCodeAt(0) + 0xfee0))).join("");

describe("boundedHomeHelpConsentCommand spellings", () => {
  test("fullwidth verb, code and revision read as the same command", () => {
    expect(boundedHomeHelpConsentCommand(fullwidth(`YES HOME HELP ${code} 2`))).toEqual({ kind: "answer", id, revision: 2, decision: "accept" });
    expect(boundedHomeHelpConsentCommand(`ＹＥＳ ＨＯＭＥ ＨＥＬＰ ${code} ２`)).toEqual({ kind: "answer", id, revision: 2, decision: "accept" });
  });
  test("a wrapped command reads, while two commands and a question stay invalid", () => {
    expect(boundedHomeHelpConsentCommand(`YES HOME\nHELP ${code} 2`)).toEqual({ kind: "answer", id, revision: 2, decision: "accept" });
    expect(boundedHomeHelpConsentCommand(`YES HOME HELP ${code} 2\nNO HOME HELP ${code} 2`)).toEqual({ kind: "invalid" });
    expect(boundedHomeHelpConsentCommand(`NO HOME HELP ${code} 2?`)).toEqual({ kind: "invalid" });
    expect(boundedHomeHelpConsentCommand(`NO HOME HELP ${code} 2.`)).toEqual({ kind: "answer", id, revision: 2, decision: "decline" });
  });
});
