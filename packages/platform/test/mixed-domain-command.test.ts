import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("parseDomainCommand mixed enable and disable", () => {
  test("a mixed message is unread instead of applying one action to every domain", () => {
    expect(parseDomainCommand("enable dating and disable business")).toBeNull();
    expect(parseDomainCommand("turn off dating, turn on business")).toBeNull();
    expect(parseDomainCommand("stop dating, start business")).toBeNull();
    expect(parseDomainCommand("opt out of dating, opt in to business")).toBeNull();
  });

  test("single-action commands still read every named domain", () => {
    expect(parseDomainCommand("enable dating and business")).toEqual({ action: "enable", domains: ["dating", "business"] });
    expect(parseDomainCommand("disable dating and business")).toEqual({ action: "disable", domains: ["dating", "business"] });
    expect(parseDomainCommand("turn on business")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("stop slop")).toEqual({ action: "disable", domains: ["dating"] });
    expect(parseDomainCommand("my domains")).toEqual({ action: "list", domains: [] });
    expect(parseDomainCommand("hello there")).toBeNull();
  });
});
