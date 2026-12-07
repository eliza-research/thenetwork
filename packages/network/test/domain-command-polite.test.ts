import { describe, expect, test } from "vitest";
import { smsDomainCommand } from "../service/service.ts";

describe("domain enable/disable command with a polite frame", () => {
  test("a thanks tail still reads as that domain command", () => {
    expect(smsDomainCommand("disable dating thanks")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("enable business thank you")).toEqual({ action: "enable", domains: ["business"] });
    expect(smsDomainCommand("turn off dating, thanks so much!")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("disable social thanks")).toEqual({ action: "disable", domains: ["friendship"] });
    expect(smsDomainCommand("disable dating please")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("disable dating pls")).toEqual({ action: "disable", domains: ["dating"] });
  });

  test("a thanks lead still reads as that domain command", () => {
    expect(smsDomainCommand("thanks, disable dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("thank you, enable business please")).toEqual({ action: "enable", domains: ["business"] });
    expect(smsDomainCommand("thx, disable dating")).toEqual({ action: "disable", domains: ["dating"] });
  });

  test("quoted, reported, conditional, and category texts stay unread", () => {
    expect(smsDomainCommand("she said disable dating thanks")).toBeNull();
    expect(smsDomainCommand('"disable dating thanks"')).toBeNull();
    expect(smsDomainCommand("if I disable dating, thanks")).toBeNull();
    expect(smsDomainCommand("enable business thanks for nothing")).toBeNull();
    expect(smsDomainCommand("disable social thanks for nothing")).toBeNull();
    expect(smsDomainCommand("turn off dating suggestions")).toBeNull();
    expect(smsDomainCommand("turn off dating suggestions thanks")).toBeNull();
    expect(smsDomainCommand("enable business thank  you")).toEqual({ action: "enable", domains: ["business"] });
    expect(smsDomainCommand("turn off dating suggestions thank  you")).toBeNull();
    expect(smsDomainCommand("thanks")).toBeNull();
  });
});
