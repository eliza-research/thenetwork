import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-entrepreneurs-business", () => {
  test("plat-domain-entrepreneurs-business", () => {
    expect(parseDomainCommand("enable entrepreneurs")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
