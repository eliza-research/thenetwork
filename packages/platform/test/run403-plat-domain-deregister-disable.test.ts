import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-deregister-disable", () => {
  test("plat-domain-deregister-disable", () => {
    expect(parseDomainCommand("deregister dating")).toEqual({ action: "disable", domains: ["love"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["love"] });
  });
});
