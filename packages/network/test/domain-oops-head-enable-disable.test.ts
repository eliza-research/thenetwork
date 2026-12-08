import { describe, expect, test } from "vitest";
import { smsDomainCommand } from "../service/service.ts";

describe("oops-headed domain enable/disable commands", () => {
  test("disables a domain when the command starts with oops", () => {
    expect(smsDomainCommand("oops, turn off dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("oops, disable dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("oops, turn off dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("oops! turn off dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("Oops, disable friendship")).toEqual({ action: "disable", domains: ["friendship"] });
    expect(smsDomainCommand("oops, opt out of dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("oops, turn off business")).toEqual({ action: "disable", domains: ["business"] });
    expect(smsDomainCommand("oops, stop dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("oops, please turn off dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("oops, turn off dating?")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("oops turn off dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("oops, turn off dating and friendship")).toEqual({
      action: "disable",
      domains: ["dating", "friendship"],
    });
    expect(smsDomainCommand("oops, turn off all domains")).toEqual({
      action: "disable",
      domains: ["dating", "friendship", "business"],
    });
  });

  test("reads a period-headed oops command", () => {
    expect(smsDomainCommand("Oops. Turn off dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("Oops. Turn on business")).toEqual({ action: "enable", domains: ["business"] });
    expect(smsDomainCommand("oops. turn off dating")).toEqual({ action: "disable", domains: ["dating"] });
  });

  test("enables a domain when the command starts with oops", () => {
    expect(smsDomainCommand("oops, turn on business")).toEqual({ action: "enable", domains: ["business"] });
    expect(smsDomainCommand("oops, enable business")).toEqual({ action: "enable", domains: ["business"] });
    expect(smsDomainCommand("oops, turn on dating")).toEqual({ action: "enable", domains: ["dating"] });
  });

  test("bare commands still parse the same way", () => {
    expect(smsDomainCommand("turn off dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("disable dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("turn on business")).toEqual({ action: "enable", domains: ["business"] });
    expect(smsDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });

  test("oops-headed non-commands stay unread", () => {
    expect(smsDomainCommand("oops")).toBeNull();
    expect(smsDomainCommand("oops.")).toBeNull();
    expect(smsDomainCommand("oops. I love dating")).toBeNull();
    expect(smsDomainCommand("oops, I love dating")).toBeNull();
    expect(smsDomainCommand("oops, show me dating")).toBeNull();
    expect(smsDomainCommand("whoops, turn off dating")).toBeNull();
    expect(smsDomainCommand("oopsie, turn off dating")).toBeNull();
    expect(smsDomainCommand("oops, I have to drop my friend off at the airport")).toBeNull();
    expect(smsDomainCommand("oops, Turn on dating suggestions")).toBeNull();
    expect(smsDomainCommand("oops, my domains")).toBeNull();
  });
});
