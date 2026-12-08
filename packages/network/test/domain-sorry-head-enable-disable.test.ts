import { describe, expect, test } from "vitest";
import { smsDomainCommand } from "../service/service.ts";

describe("sorry-headed domain enable/disable command", () => {
  test("reads a sorry-headed disable command like the bare form", () => {
    expect(smsDomainCommand("sorry, turn off dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("sorry turn off dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("so sorry, disable dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("very sorry, turn off dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("i'm sorry, opt out of dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("i am sorry, turn off business")).toEqual({ action: "disable", domains: ["business"] });
    expect(smsDomainCommand("sorry, turn off dating and friendship")).toEqual({ action: "disable", domains: ["dating", "friendship"] });
    expect(smsDomainCommand("sorry, turn off all domains")).toEqual({ action: "disable", domains: ["dating", "friendship", "business"] });
    expect(smsDomainCommand("sorry, can you turn off dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("sorry, please turn off dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("Sorry. Turn off dating.")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("I'm sorry. Turn off dating.")).toEqual({ action: "disable", domains: ["dating"] });
  });

  test("reads a sorry-headed enable command like the bare form", () => {
    expect(smsDomainCommand("sorry, turn on business")).toEqual({ action: "enable", domains: ["business"] });
    expect(smsDomainCommand("i'm sorry, enable friendship")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(smsDomainCommand("sorry, opt in to dating")).toEqual({ action: "enable", domains: ["dating"] });
  });

  test("keeps the bare forms working", () => {
    expect(smsDomainCommand("turn off dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("disable dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("enable business")).toEqual({ action: "enable", domains: ["business"] });
    expect(smsDomainCommand("sorry, turn off dating tomorrow")).toEqual(smsDomainCommand("turn off dating tomorrow"));
  });

  test("an apology preserves an explicit enable command at the word limit", () => {
    const command = "I would like to turn on dating and friendship and business again";
    const expected = { action: "enable", domains: ["dating", "friendship", "business"] };
    expect(smsDomainCommand(command)).toEqual(expected);
    expect(smsDomainCommand("Sorry, " + command)).toEqual(expected);
  });

  test("recognizes uppercase and curly-apostrophe variants", () => {
    expect(smsDomainCommand(" I’M SORRY, TURN ON BUSINESS ")).toEqual({ action: "enable", domains: ["business"] });
    expect(smsDomainCommand("   ")).toBeNull();
  });

  test("still refuses apologies and non-command texts", () => {
    expect(smsDomainCommand("sorry")).toBeNull();
    expect(smsDomainCommand("sorry, not now")).toBeNull();
    expect(smsDomainCommand("sorry I missed your message")).toBeNull();
    expect(smsDomainCommand("sorry, I don't want to turn off dating")).toBeNull();
    expect(smsDomainCommand("sorry about the delay")).toBeNull();
    expect(smsDomainCommand("I'm sorry, I can't make it")).toBeNull();
    expect(smsDomainCommand("sorry, turn off the lights")).toBeNull();
    expect(smsDomainCommand("sorry, turn on dating suggestions")).toBeNull();
  });
});
