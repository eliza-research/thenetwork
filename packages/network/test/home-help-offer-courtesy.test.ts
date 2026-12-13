import { describe, expect, test } from "vitest";
import { boundedHomeHelpCommand } from "../service/bounded-home-help-intake.ts";

describe("home-help offer courtesy", () => {
  test("please and thanks around an offer or its withdrawal keep the command", () => {
    expect(boundedHomeHelpCommand("please offer home help")).toEqual({ kind: "offer" });
    expect(boundedHomeHelpCommand("offer home help, thanks")).toEqual({ kind: "offer" });
    expect(boundedHomeHelpCommand("withdraw home help offer please")).toEqual({ kind: "withdraw_offer" });
    expect(boundedHomeHelpCommand("offer home help tomorrow")).toEqual({ kind: "invalid" });
  });
});
