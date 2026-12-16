import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-freeze-disable", () => {
  test("plat-domain-freeze-disable", () => {
    expect(parseDomainCommand("freeze dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
