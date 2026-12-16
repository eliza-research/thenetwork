import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-list-signed-up", () => {
  test("plat-domain-list-signed-up", () => {
    expect(parseDomainCommand("what am I signed up for?")).toEqual({ action: "list", domains: [] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
