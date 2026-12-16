import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-list-apps", () => {
  test("plat-domain-list-apps", () => {
    expect(parseDomainCommand("what apps am I in?")).toEqual({ action: "list", domains: [] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
