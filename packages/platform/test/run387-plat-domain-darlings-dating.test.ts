import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-darlings-dating", () => {
  test("plat-domain-darlings-dating", () => {
    expect(parseDomainCommand("enable darlings")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("enable darling")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
