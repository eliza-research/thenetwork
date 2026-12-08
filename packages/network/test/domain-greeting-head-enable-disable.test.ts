import { describe, expect, test } from "vitest";
import { smsDomainCommand } from "../service/service.ts";

describe("greeting-headed domain enable/disable commands", () => {
  test("disables a domain when the command starts with hey/hi/hello", () => {
    expect(smsDomainCommand("hey, turn off dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("hi, disable dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("hello, turn off dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("hey! turn off dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("Hey, disable friendship")).toEqual({ action: "disable", domains: ["friendship"] });
    expect(smsDomainCommand("hi, opt out of dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("hey, turn off business")).toEqual({ action: "disable", domains: ["business"] });
    expect(smsDomainCommand("hello, stop dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("hey, please turn off dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("hey, turn off dating?")).toEqual({ action: "disable", domains: ["dating"] });
  });

  test("enables a domain when the command starts with hey/hi/hello", () => {
    expect(smsDomainCommand("hey, turn on business")).toEqual({ action: "enable", domains: ["business"] });
    expect(smsDomainCommand("hi, enable business")).toEqual({ action: "enable", domains: ["business"] });
    expect(smsDomainCommand("hello, turn on dating")).toEqual({ action: "enable", domains: ["dating"] });
  });

  test("bare commands still parse the same way", () => {
    expect(smsDomainCommand("turn off dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("disable dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("turn on business")).toEqual({ action: "enable", domains: ["business"] });
    expect(smsDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });

  test("greeting-headed non-commands stay unread", () => {
    expect(smsDomainCommand("hey, I love dating")).toBeNull();
    expect(smsDomainCommand("hey, show me dating")).toBeNull();
    expect(smsDomainCommand("heyday, turn off dating")).toBeNull();
    expect(smsDomainCommand("high, turn off dating")).toBeNull();
    expect(smsDomainCommand("hey, I have to drop my friend off at the airport")).toBeNull();
    expect(smsDomainCommand("hey, We're hiring a data analyst, start in 2 weeks")).toBeNull();
    expect(smsDomainCommand("hey, Turn on dating suggestions")).toBeNull();
    expect(smsDomainCommand("hey, my domains")).toBeNull();
  });
});
