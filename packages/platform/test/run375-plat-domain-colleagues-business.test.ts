import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-colleagues-business", () => {
  test("plat-domain-colleagues-business", () => {
    expect(parseDomainCommand("enable colleagues")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable colleague")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
