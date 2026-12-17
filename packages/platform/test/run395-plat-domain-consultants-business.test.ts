import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-consultants-business", () => {
  test("plat-domain-consultants-business", () => {
    expect(parseDomainCommand("enable consultants")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable consultant")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
