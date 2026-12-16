import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-spouses-dating", () => {
  test("plat-domain-spouses-dating", () => {
    expect(parseDomainCommand("enable spouses")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("enable spouse")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
