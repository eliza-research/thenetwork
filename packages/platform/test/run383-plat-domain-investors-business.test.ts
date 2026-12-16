import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-investors-business", () => {
  test("plat-domain-investors-business", () => {
    expect(parseDomainCommand("enable investors")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable investor")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
