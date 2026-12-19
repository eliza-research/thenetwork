import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("parseDomainCommand negated cues", () => {
  test("a negated cue is not acted on as the cue it names", () => {
    expect(parseDomainCommand("don't disable love")).toBeNull();
    expect(parseDomainCommand("do not turn off dating")).toBeNull();
    expect(parseDomainCommand("never enable career")).toBeNull();
    expect(parseDomainCommand("don't want to disable love")).toBeNull();
  });

  test("plain cues still parse", () => {
    expect(parseDomainCommand("disable love")).toEqual({ action: "disable", domains: ["love"] });
    expect(parseDomainCommand("enable career")).toEqual({ action: "enable", domains: ["career"] });
  });
});
