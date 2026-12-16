import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-couples-dating", () => {
  test("plat-domain-couples-dating", () => {
    expect(parseDomainCommand("enable couples")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("enable couple")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
