import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-partners-dating", () => {
  test("plat-domain-partners-dating", () => {
    expect(parseDomainCommand("enable partners")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("enable partner")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
