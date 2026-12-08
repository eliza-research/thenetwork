import { describe, expect, test } from "vitest";
import { smsDomainCommand } from "../service/service.ts";

describe("ty or many-thanks tailed domain enable/disable command", () => {
  test("reads a ty tailed enable command like the bare form", () => {
    expect(smsDomainCommand("enable business ty")).toEqual({ action: "enable", domains: ["business"] });
    expect(smsDomainCommand("opt in to dating ty")).toEqual({ action: "enable", domains: ["dating"] });
    expect(smsDomainCommand("enable dating and business ty")).toEqual({ action: "enable", domains: ["dating", "business"] });
    expect(smsDomainCommand("enable all domains ty")).toEqual({ action: "enable", domains: ["dating", "friendship", "business"] });
  });

  test("reads a many-thanks tailed enable command like the bare form", () => {
    expect(smsDomainCommand("enable business many thanks")).toEqual({ action: "enable", domains: ["business"] });
    expect(smsDomainCommand("turn on business many thank you")).toEqual({ action: "enable", domains: ["business"] });
    expect(smsDomainCommand("enable friendships many thx")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(smsDomainCommand("enable business many thanks so much")).toEqual({ action: "enable", domains: ["business"] });
    expect(smsDomainCommand("ENABLE BUSINESS TY !")).toEqual({ action: "enable", domains: ["business"] });
    expect(smsDomainCommand("enable business many thanks !")).toEqual({ action: "enable", domains: ["business"] });
  });

  test("reads every domain in a ty or many-thanks tailed disable command", () => {
    expect(smsDomainCommand("turn off dating and friendship ty")).toEqual({ action: "disable", domains: ["dating", "friendship"] });
    expect(smsDomainCommand("turn off dating and friendship many thanks")).toEqual({ action: "disable", domains: ["dating", "friendship"] });
    expect(smsDomainCommand("turn off all domains ty")).toEqual({ action: "disable", domains: ["dating", "friendship", "business"] });
    expect(smsDomainCommand("disable everything many thanks")).toEqual({ action: "disable", domains: ["dating", "friendship", "business"] });
    expect(smsDomainCommand("TURN OFF DATING, TY!")).toEqual({ action: "disable", domains: ["dating"] });
  });

  test("keeps the bare forms working", () => {
    expect(smsDomainCommand("turn off dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("enable business")).toEqual({ action: "enable", domains: ["business"] });
  });

  test("still refuses category, quoted, reported, and conditional texts", () => {
    expect(smsDomainCommand("turn off dating suggestions ty")).toBeNull();
    expect(smsDomainCommand("turn off dating suggestions, ty !")).toBeNull();
    expect(smsDomainCommand("turn on dating suggestions many thanks")).toBeNull();
    expect(smsDomainCommand("she said disable dating ty")).toBeNull();
    expect(smsDomainCommand('"disable dating ty"')).toBeNull();
    expect(smsDomainCommand("if I disable dating, ty")).toBeNull();
    expect(smsDomainCommand("enable business ty for nothing")).toBeNull();
    expect(smsDomainCommand("ty")).toBeNull();
    expect(smsDomainCommand("many thanks")).toBeNull();
  });
});
