import { describe, expect, test } from "vitest";
import { smsDomainCommand } from "../service/service.ts";

describe("thanks-headed domain enable/disable command", () => {
  test("reads a thanks-headed disable command like the bare form", () => {
    expect(smsDomainCommand("thanks, turn off dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("thank you, disable dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("thx, opt out of dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("ty, turn off business")).toEqual({ action: "disable", domains: ["business"] });
    expect(smsDomainCommand("thanks so much, turn off dating")).toEqual({ action: "disable", domains: ["dating"] });
  });

  test("reads a thanks-headed enable command like the bare form", () => {
    expect(smsDomainCommand("thanks, turn on business")).toEqual({ action: "enable", domains: ["business"] });
    expect(smsDomainCommand("thank you, enable friendships")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(smsDomainCommand("thanks, opt in to dating")).toEqual({ action: "enable", domains: ["dating"] });
  });

  test("keeps the bare forms working", () => {
    expect(smsDomainCommand("turn off dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("disable dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("enable business")).toEqual({ action: "enable", domains: ["business"] });
  });

  test("still refuses participation-category and non-command texts", () => {
    expect(smsDomainCommand("Turn on dating suggestions")).toBeNull();
    expect(smsDomainCommand("thanks, turn on dating suggestions")).toBeNull();
    expect(smsDomainCommand("Turn off hobby suggestions")).toBeNull();
    expect(smsDomainCommand("We're hiring a data analyst, start in 2 weeks")).toBeNull();
    expect(smsDomainCommand("thanks, I have to drop my friend off at the airport")).toBeNull();
    expect(smsDomainCommand("Pause me until next Friday, I'm slammed at work")).toBeNull();
  });
});
