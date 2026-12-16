import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-careers-business", () => {
  test("plat-domain-careers-business", () => {
    expect(parseDomainCommand("enable careers")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable career")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
