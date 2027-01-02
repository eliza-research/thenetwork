import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("parseDomainCommand list requests", () => {
  test("plural lane/domain list requests still list", () => {
    expect(parseDomainCommand("my lanes")).toEqual({ action: "list", domains: [] });
    expect(parseDomainCommand("what domains am i in?")).toEqual({ action: "list", domains: [] });
  });
  test("singular lane list requests list too", () => {
    expect(parseDomainCommand("what lane am i in?")).toEqual({ action: "list", domains: [] });
    expect(parseDomainCommand("which lane am i in?")).toEqual({ action: "list", domains: [] });
    expect(parseDomainCommand("show my lane")).toEqual({ action: "list", domains: [] });
  });
  test("singular lane-selection questions are not list requests", () => {
    expect(parseDomainCommand("Which lane is best for finding a cofounder?")).toBeNull();
    expect(parseDomainCommand("what lane should i join?")).toBeNull();
  });
});
